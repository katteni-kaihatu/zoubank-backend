require('reflect-metadata');
const test=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {spawn}=require('node:child_process');
const {mkdirSync,writeFileSync}=require('node:fs');
const {Module}=require('@nestjs/common');
const {NestFactory}=require('@nestjs/core');
const {PrismaService}=require('../dist/prisma/prisma.service');
const {UserService}=require('../dist/user/user.service');
const {ApiKeyService}=require('../dist/user/api-key.service');
const {AccountsController}=require('../dist/user/accounts.controller');
const {TransactionController}=require('../dist/transaction/transaction.controller');
const {TransactionService}=require('../dist/transaction/transaction.service');

test('Misskey recipient lookup and transfers through real HTTP and PostgreSQL',async t=>{
  assert.match(process.env.DATABASE_URL??'',/\/bank_recipient_test(?:\?|$)/,'Use only the isolated recipient test database');
  const db=new PrismaService(),users=new UserService(db),ledger=new TransactionService(db);
  const suffix=randomUUID(),authId=randomUUID(),alias=randomUUID(),legacyAuth=randomUUID();
  const sender=await db.user.create({data:{authUserId:randomUUID(),accountName:'sender',branchName:suffix,accountNumber:'1000001',balance:50}});
  const recipient=await db.user.create({data:{authUserId:authId,accountName:'recipient',branchName:suffix,accountNumber:'1000002'}});
  const legacy=await db.user.create({data:{resoniteUserId:'U-legacy-'+suffix,accountName:'legacy',branchName:suffix,accountNumber:'1000003'}});
  await db.userAlias.create({data:{key:'auth:'+alias,userId:recipient.id}});
  const originalFetch=global.fetch;
  const saved={AUTH_PUBLIC_KEY_URL:process.env.AUTH_PUBLIC_KEY_URL,LOCAL_DEV_MODE:process.env.LOCAL_DEV_MODE};
  process.env.AUTH_PUBLIC_KEY_URL='https://auth.resonite.love/api/publickey';delete process.env.LOCAL_DEV_MODE;
  const seen=[];
  global.fetch=async(input,options={})=>{
    const url=new URL(input);
    if(['misskey.grid-space.io','misskey.resonite.love'].includes(url.hostname)){
      seen.push(url.origin);
      const {username,host}=JSON.parse(options.body);assert.equal(host,null);
      if(username==='unknown')return Response.json({}, {status:404});
      if(username==='unavailable')return Response.json({}, {status:503});
      return Response.json({id:username+'ID',username,host:null});
    }
    if(url.origin==='https://auth.resonite.love'){
      seen.push(url.origin);
      if(url.searchParams.get('misskeyId')==='unlinkedID')return Response.json({success:false});
      if(url.searchParams.get('misskeyId')==='legacyID')return Response.json({success:true,data:{id:legacyAuth,resoniteUserId:legacy.resoniteUserId}});
      return Response.json({success:true,data:{id:alias}});
    }
    return originalFetch(input,options);
  };
  class TestModule{}
  Module({controllers:[AccountsController,TransactionController],providers:[{provide:UserService,useValue:users},{provide:ApiKeyService,useValue:{}},{provide:TransactionService,useValue:ledger}]})(TestModule);
  const http=await NestFactory.create(TestModule,{logger:false});
  http.use((req,_res,next)=>{req.session={user:req.headers['x-test-user']?{id:req.headers['x-test-user']}:undefined};next();});
  await http.listen(0,'127.0.0.1');const base=await http.getUrl();
  const call=async(path,body,actor=sender.id)=>{
    const response=await originalFetch(base+path,{method:body?'POST':'GET',headers:{'Content-Type':'application/json',...(actor?{'x-test-user':actor}:{})},...(body?{body:JSON.stringify(body)}:{})});
    return {status:response.status,data:await response.json()};
  };
  const resolve=value=>call('/accounts/resolve?recipient='+encodeURIComponent(value));
  try{
    await t.test('both supported hosts and Auth aliases resolve to the existing main account without writes',async()=>{
      const count=await db.user.count();const history=await db.transaction.count();
      for(const handle of ['@fixture@misskey.grid-space.io','fixture@misskey.resonite.love']){
        const result=await resolve(handle);assert.equal(result.status,200);
        assert.deepEqual(result.data,{id:recipient.id,accountName:'recipient',branchName:suffix,accountNumber:'1000002',matchedBy:'misskey',isMainAccount:true});
      }
      assert.equal(await db.user.count(),count);assert.equal(await db.transaction.count(),history);
      assert(seen.includes('https://misskey.grid-space.io'));assert(seen.includes('https://misskey.resonite.love'));
    });
    await t.test('legacy verified Resonite wallets are found without creating an Auth wallet',async()=>{
      const count=await db.user.count();
      assert.equal((await resolve('@legacy@misskey.grid-space.io')).data.id,legacy.id);
      assert.equal(await db.user.count(),count);
    });
    await t.test('unsupported, missing, unlinked and unavailable identities fail without moving or creating balances',async()=>{
      const count=await db.user.count(),history=await db.transaction.count();const outbound=seen.length;
      assert.equal((await resolve('@fixture@evil.example')).status,400);assert.equal(seen.length,outbound);
      assert.equal((await resolve('@unknown@misskey.grid-space.io')).status,404);
      assert.equal((await resolve('@unlinked@misskey.grid-space.io')).status,404);
      assert.equal((await resolve('@unavailable@misskey.grid-space.io')).status,503);
      assert.equal((await call('/accounts/resolve?recipient=%40fixture%40misskey.grid-space.io',undefined,null)).status,401);
      assert.equal(await db.user.count(),count);assert.equal(await db.transaction.count(),history);
    });
    await t.test('the normal transfer API accepts a handle and returns its bank transaction ID',async()=>{
      const result=await call('/transaction',{recipientId:'@fixture@misskey.grid-space.io',amount:'3',memo:'recipient test'});
      assert.equal(result.status,201);assert.equal(typeof result.data.transactionId,'number');
      const transaction=await db.transaction.findUniqueOrThrow({where:{id:result.data.transactionId}});
      assert.equal(transaction.senderUserId,sender.id);assert.equal(transaction.recipientUserId,recipient.id);
      assert.equal((await db.user.findUniqueOrThrow({where:{id:sender.id}})).balance.toString(),'47');
      assert.equal((await db.user.findUniqueOrThrow({where:{id:recipient.id}})).balance.toString(),'3');
      const before=await db.transaction.count();
      assert.equal((await call('/transaction',{recipientId:'@unlinked@misskey.grid-space.io',amount:'1'})).status,404);
      assert.equal(await db.transaction.count(),before);
    });
    await t.test('Postman contract collection',async()=>{
      let output='';const code=await new Promise((resolve,reject)=>{
        const child=spawn('postman',['collection','run','postman/collections/misskey-recipients','--env-var','baseUrl='+base,'--env-var','actor='+sender.id,'--env-var','recipientId='+recipient.id,'--no-report-events']);
        child.on('error',reject);child.stdout.on('data',b=>{output+=b;});child.stderr.on('data',b=>{output+=b;});child.on('exit',resolve);
      });mkdirSync('.tmp',{recursive:true});writeFileSync('.tmp/misskey-recipient-postman.log',output);assert.equal(code,0,output);
    });
  }finally{
    global.fetch=originalFetch;
    for(const [key,value]of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}
    await http.close();
    const ids=[sender.id,recipient.id,legacy.id];
    await db.transaction.deleteMany({where:{OR:[{senderUserId:{in:ids}},{recipientUserId:{in:ids}}]}});
    await db.userAlias.deleteMany({where:{userId:{in:ids}}});await db.user.deleteMany({where:{id:{in:ids}}});await db.$disconnect();
  }
});
