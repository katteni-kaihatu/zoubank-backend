require('reflect-metadata');
const assert = require('node:assert/strict');
const http = require('node:http');
const {randomBytes} = require('node:crypto');
const {generateKeyPair,exportSPKI,SignJWT} = require('jose');
const {NestFactory} = require('@nestjs/core');
const session = require('express-session');

(async () => {
  assert.match(process.env.DATABASE_URL ?? '', /\/bank_test(?:\?|$)/, 'Only the isolated bank_test database is allowed');
  delete process.env.ADMIN_API_TOKEN;
  process.env.APP_AUDIENCE='http://127.0.0.1:3403';
  process.env.AUTH_PUBLIC_KEY_URL='http://127.0.0.1:53435/publickey';
  const {PrismaService}=require('../dist/prisma/prisma.service');
  const prisma=new PrismaService();
  await prisma.userAlias.deleteMany(); await prisma.transaction.deleteMany();
  await prisma.user.deleteMany({where:{ownerId:{not:null}}}); await prisma.user.deleteMany();
  await prisma.user.create({data:{id:'http-owner-wallet',authUserId:'82d3b871-1b3a-4b4f-9301-a034b7f3e640',displayName:'本人',accountName:'本人名義',branchName:'本店',accountNumber:'8427163',balance:'100'}});
  await prisma.user.create({data:{id:'http-other-wallet',authUserId:'61976fd8-e714-4d73-b63a-22c9bcb05726',displayName:'別人',accountName:'別人名義',branchName:'本店',accountNumber:'6528091',balance:'10'}});
  await prisma.user.create({data:{id:'http-resonite-wallet',resoniteUserId:'U-test-receiver',accountName:'Resonite連携口座',branchName:'本店',accountNumber:'1379246',balance:'0'}});
  await prisma.$disconnect();
  const {publicKey,privateKey}=await generateKeyPair('EdDSA');
  const key=await exportSPKI(publicKey);
  const fixture=http.createServer(async(req,res)=>{
    res.setHeader('Content-Type','application/json');
    if(req.url==='/publickey') return res.end(JSON.stringify({key}));
    if(req.url==='/token/owner'||req.url==='/token/other') {
      const other=req.url.endsWith('/other');
      const token=await new SignJWT({id:other?'61976fd8-e714-4d73-b63a-22c9bcb05726':'82d3b871-1b3a-4b4f-9301-a034b7f3e640',displayName:other?'別人':'本人',resoniteUserId:null}).setProtectedHeader({alg:'EdDSA'}).setAudience(process.env.APP_AUDIENCE).setExpirationTime('1h').sign(privateKey);
      return res.end(JSON.stringify({token}));
    }
    res.statusCode=404; res.end('{}');
  });
  await new Promise(resolve=>fixture.listen(53435,'127.0.0.1',resolve));
  const {AppModule}=require('../dist/app.module');
  const app=await NestFactory.create(AppModule,{logger:false});
  app.use(session({name:'zoubank-session',secret:randomBytes(32).toString('hex'),resave:false,saveUninitialized:false}));
  await app.listen(3403,'127.0.0.1');
  console.log('Isolated account API tests: 127.0.0.1:3403; local token fixture: 127.0.0.1:53435; database: bank_test');
  const stop=async()=>{ await app.close(); fixture.close(); };
  process.on('SIGINT',stop); process.on('SIGTERM',stop);
})().catch(error=>{console.error(error.message);process.exitCode=1;});
