require('reflect-metadata');
const test=require('node:test'),assert=require('node:assert/strict');
const {randomUUID,randomBytes,createHash}=require('node:crypto');
const {createRequire}=require('node:module');
const {pathToFileURL}=require('node:url');
const path=require('node:path'),fs=require('node:fs'),{spawn}=require('node:child_process');
const {once}=require('node:events');
const {Module}=require('@nestjs/common'),{NestFactory}=require('@nestjs/core');

test('bank profiles use the real Auth lookup with ownership boundaries and outage fallback',async t=>{
  assert.match(process.env.DATABASE_URL??'',/\/bank_profile_test(?:\?|$)/);
  delete process.env.ADMIN_API_TOKEN;
  process.env.BANK_ADMIN_ACCOUNT_IDS='profile-admin';
  process.env.BANK_PUBLIC_ORIGIN='http://127.0.0.1:3416';
  const authRoot=process.env.KOKOAUTH_TEST_ROOT;
  assert(authRoot);
  const authRequire=createRequire(path.join(authRoot,'package.json'));
  const {PrismaClient:AuthDb}=authRequire('@prisma/client');
  const {createDirectoryRouter}=await import(pathToFileURL(path.join(authRoot,'build/directory.mjs')).href);
  const auth=new AuthDb({datasources:{db:{url:'postgresql://zoubank_dev:zoubank-dev-only@127.0.0.1:55435/auth_profile_test'}}});
  const {PrismaService}=require('../dist/prisma/prisma.service');
  const {UserService}=require('../dist/user/user.service');
  const {TransactionService}=require('../dist/transaction/transaction.service');
  const {BankAdminService}=require('../dist/admin/bank-admin.service');
  const {WalletProfileService}=require('../dist/user/wallet-profile.service');
  const {WalletProfileController}=require('../dist/user/wallet-profile.controller');
  const db=new PrismaService();
  const avatar='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j9eQAAAAASUVORK5CYII=';
  const authUser=await auth.user.create({data:{displayName:'Profile peer',resoniteUserId:'U-bank-profile-peer',avatar:{create:{dataUrl:avatar}}}});
  const authAlias=randomUUID();await auth.userAlias.create({data:{id:authAlias,userId:authUser.id}});
  const secret='kap_'+randomBytes(32).toString('base64url');
  const key=await auth.serviceApiKey.create({data:{name:'Bank integration fixture',tokenHash:createHash('sha256').update(secret).digest('hex'),prefix:secret.slice(0,12),scopes:['profile:read'],createdById:authUser.id}});
  process.env.KOKOAUTH_PROFILE_KEY=secret;
  process.env.KOKOAUTH_PROFILE_URL='http://127.0.0.1:3415/api/profiles/lookup';
  const express=authRequire('express');let failure=false,calls=0;
  const authApp=express();authApp.use(express.json());authApp.use((req,res,next)=>{calls++;if(failure)return res.sendStatus(503);next();});
  authApp.use('/api',createDirectoryRouter({prisma:auth,origin:'http://127.0.0.1:3415',getSession:async()=>null}));
  const authServer=authApp.listen(3415,'127.0.0.1');await once(authServer,'listening');
  for(const [id,extra] of [['profile-owner',{}],['profile-peer',{authUserId:authAlias}],['profile-resonite',{resoniteUserId:'U-bank-profile-peer'}],['profile-child',{ownerId:'profile-peer'}],['profile-unrelated',{}],['profile-admin',{}]]) {
    await db.user.create({data:{id,accountName:id,branchName:'profile-test',accountNumber:id,...extra}});
  }
  await db.transaction.createMany({data:['profile-peer','profile-resonite','profile-child'].map(id=>({senderUserId:'profile-owner',recipientUserId:id,amount:1,externalData:{}}))});
  await db.userAlias.create({data:{key:'wallet:retired-profile-owner',userId:'profile-owner'}});
  class TestModule{};Module({controllers:[WalletProfileController],providers:[{provide:PrismaService,useValue:db},UserService,TransactionService,BankAdminService,WalletProfileService]})(TestModule);
  const app=await NestFactory.create(TestModule,{logger:false});
  app.use((req,_res,next)=>{const id=/bank_test_actor=([^;]+)/.exec(req.headers.cookie??'')?.[1];req.session=id?{user:{id}}:{};next();});
  await app.listen(3416,'127.0.0.1');
  const request=async(ids,actor='profile-owner',route='/accounts/profile-owner/profiles',origin=process.env.BANK_PUBLIC_ORIGIN)=>{
    const response=await fetch('http://127.0.0.1:3416'+route,{method:'POST',headers:{'Content-Type':'application/json',Origin:origin,...(actor?{Cookie:'bank_test_actor='+actor}:{})},body:JSON.stringify({accountIds:ids})});
    return {status:response.status,body:await response.json()};
  };
  try {
    await t.test('anonymous, cross-origin, non-owner and unrelated lookups are denied before reaching Auth',async()=>{
      assert.equal((await request(['profile-peer'],null)).status,401);
      assert.equal((await request(['profile-peer'],'profile-owner',undefined,'https://evil.example')).status,403);
      assert.equal((await request(['profile-peer'],'profile-unrelated')).status,404);
      assert.equal((await request(['profile-unrelated'])).status,403);
      assert.equal((await request(['profile-peer'],'profile-owner','/admin/profiles')).status,403);
      assert.equal(calls,0);
    });
    await t.test('Auth aliases, Resonite IDs and child wallet ownership all resolve to the limited owner profile',async()=>{
      const result=await request(['profile-peer','profile-resonite','profile-child']);assert.equal(result.status,200);assert(result.body.available);
      for(const profile of Object.values(result.body.profiles))assert.deepEqual(profile,{displayName:'Profile peer',avatarDataUrl:avatar});
      assert.equal((await request(['profile-peer'],'retired-profile-owner')).status,200);
      const before=calls;await request(['profile-peer']);assert.equal(calls,before,'profile cache avoids repeated calls');
      const admin=await request(['profile-unrelated'],'profile-admin','/admin/profiles');assert.equal(admin.status,200);assert.equal(admin.body.profiles['profile-unrelated'],null);
      assert.equal((await request(['profile-peer','profile-peer'])).status,400);
    });
    if(process.env.RUN_POSTMAN==='1') await t.test('saved profile API collection passes',async()=>{
      fs.mkdirSync('.tmp',{recursive:true});const output=fs.openSync('.tmp/profile-lookup-postman.txt','w');
      try{await new Promise((resolve,reject)=>{const child=spawn('postman',['collection','run','postman/collections/profile-lookup','--no-report-events'],{shell:true,windowsHide:true,stdio:['ignore',output,output]});child.on('error',reject);child.on('exit',code=>code===0?resolve():reject(new Error('Postman profile checks failed')));});}finally{fs.closeSync(output);}
    });
    await t.test('upstream failure and revoked keys return an unavailable profile without changing history',async()=>{
      const count=await db.transaction.count();failure=true;process.env.KOKOAUTH_PROFILE_URL+='?outage';
      const result=await request(['profile-peer']);assert.equal(result.status,200);assert.equal(result.body.available,false);assert.equal(result.body.profiles['profile-peer'],null);
      failure=false;await auth.serviceApiKey.update({where:{id:key.id},data:{revokedAt:new Date()}});process.env.KOKOAUTH_PROFILE_URL+='-revoked';
      assert.equal((await request(['profile-peer'])).body.available,false);
      assert.equal(await db.transaction.count(),count);
    });
  }finally{
    await app.close();authServer.close();await once(authServer,'close');
    await db.transaction.deleteMany();await db.user.deleteMany({where:{ownerId:{not:null}}});await db.user.deleteMany();await db.$disconnect();
    await auth.serviceApiKey.delete({where:{id:key.id}});await auth.user.delete({where:{id:authUser.id}});await auth.$disconnect();
  }
});
