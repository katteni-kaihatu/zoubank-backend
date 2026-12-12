require('reflect-metadata');
const test = require('node:test');
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {Prisma} = require('@prisma/client');
const {Module} = require('@nestjs/common');
const {NestFactory} = require('@nestjs/core');
const {PrismaService} = require('../dist/prisma/prisma.service');
const {UserService} = require('../dist/user/user.service');
const {GamePaymentService} = require('../dist/game/game-payment.service');
const {GamePaymentController} = require('../dist/game/game-payment.controller');
const {PaymentAuthorizationService} = require('../dist/game/payment-authorization.service');
const {PaymentAuthorizationController} = require('../dist/game/payment-authorization.controller');
const {recordTransferWithin,burnBalanceWithin} = require('../dist/transaction/ledger');

test('creator registration, scoped allowance and funded payments', async t => {
  assert.match(process.env.DATABASE_URL ?? '', /\/bank_authorization_test(?:\?|$)/);
  process.env.APP_AUDIENCE='http://bank.test'; delete process.env.BANK_PUBLIC_ORIGIN;
  const db=new PrismaService(), users=new UserService(db), payments=new GamePaymentService(db,users), grants=new PaymentAuthorizationService(db,users,payments);
  const suffix=randomUUID();
  const account=async (name,extra={})=>db.user.create({data:{accountName:name,branchName:suffix,accountNumber:String(1000000+Math.floor(Math.random()*9000000)),...extra}});
  const payer=await account('payer',{authUserId:'payer-'+suffix,balance:10000});
  const stranger=await account('stranger',{balance:10000});
  const creator=await account('creator');
  const wallet=await account('funded wallet',{ownerId:creator.id,balance:1000});
  class TestModule {}
  Module({controllers:[GamePaymentController,PaymentAuthorizationController],providers:[{provide:PrismaService,useValue:db},{provide:UserService,useValue:users},{provide:GamePaymentService,useValue:payments},{provide:PaymentAuthorizationService,useValue:grants}]})(TestModule);
  const http=await NestFactory.create(TestModule,{logger:false});
  http.use((req,_res,next)=>{req.session={user:req.headers['x-test-user']?{id:req.headers['x-test-user']}:undefined};next();});
  await http.listen(0,'127.0.0.1'); const base=await http.getUrl();
  const call=async(path,method='GET',body,actor,key,origin='http://bank.test')=>{
    const response=await fetch(base+path,{method,headers:{'Content-Type':'application/json',Origin:origin,...(actor?{'x-test-user':actor}:{}),...(key?{Authorization:'Bearer '+key}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});
    return {status:response.status,data:await response.json()};
  };
  let app,key,grant,first,concurrent;
  const make=(overrides={})=>payments.create(app,{reference:randomUUID(),payerAuthId:payer.authUserId,stake:100,rewardLimit:500,...overrides});
  const value=async id=>db.user.findUniqueOrThrow({where:{id}});
  const request=(payment,additionalAmount=200,authorizationId)=>grants.request(app,{reference:randomUUID(),paymentId:payment.id,additionalAmount,...(authorizationId?{authorizationId}:{}),perPaymentLimit:500,validDays:30});
  try {
    await t.test('registration requires the owner and bank origin; key returned once',async()=>{
      assert.equal((await call('/applications','POST',{name:'test',walletId:wallet.id,returnUrl:'https://game.example/return'},creator.id,null,'https://evil.example')).status,403);
      assert.equal((await call('/applications','POST',{name:'test',walletId:wallet.id,returnUrl:'https://game.example/return'},stranger.id)).status,404);
      const result=await call('/applications','POST',{name:'Creator game',walletId:wallet.id,returnUrl:'https://game.example/return'},creator.id);
      assert.equal(result.status,201); key=result.data.apiKey; app=await payments.authenticate('Bearer '+key);
      const listed=await call('/applications','GET',undefined,creator.id);
      assert.equal(listed.data.length,1); assert.equal(JSON.stringify(listed.data).includes(key),false); assert.equal('apiKeyHash' in listed.data[0],false);
      assert.equal((await call('/applications')).status,401);
    });
    await t.test('only a payer session can consent, not an app key or foreign session',async()=>{
      first=await make(); const input={reference:randomUUID(),paymentId:first.id,additionalAmount:200,perPaymentLimit:500,validDays:30}; const req=await grants.request(app,input);
      assert.equal((await call(`/payment-authorizations/requests/${req.id}/approve`,'POST',{accountId:payer.id},null,key)).status,401);
      await assert.rejects(grants.approve(stranger.id,req.id,{accountId:payer.id}),{status:404});
      assert.equal((await call(`/payment-authorizations/requests/${req.id}/approve`,'POST',{accountId:payer.id},payer.id,null,'https://evil.example')).status,403);
      const results=await Promise.all(Array.from({length:5},()=>grants.approve(payer.id,req.id,{accountId:payer.id})));
      grant=results[0].authorization;
      assert.equal((await grants.request(app,input)).id,req.id);
      assert.equal(grant.totalLimit,200); assert.equal(grant.used,100);
      assert.equal((await value(payer.id)).balance.toString(),'9900');
      assert.equal(await db.transaction.count({where:{externalData:{path:['customData','gamePaymentId'],equals:first.id}}}),1);
      assert.equal((await value(wallet.id)).reservedBalance.toString(),'500');
    });
    await t.test('first-time bank users can reach consent without an existing wallet',async()=>{
      const p=await make({payerAuthId:'not-yet-a-bank-user-'+suffix});
      assert.equal((await grants.available(app,p.id)).ready,false);
      const req=await request(p);
      assert.ok(req.confirmationUrl.includes('/authorize-payment'));
    });
    await t.test('ordinary transfers and conversion cannot consume reserved rewards',async()=>{
      await assert.rejects(db.$transaction(async tx=>{
        await tx.$queryRaw`SELECT id FROM "User" WHERE id=${wallet.id} FOR UPDATE`;
        await recordTransferWithin(tx,await tx.user.findUniqueOrThrow({where:{id:wallet.id}}),payer,new Prisma.Decimal(601),{});
      }),{status:400});
      await assert.rejects(db.$transaction(tx=>burnBalanceWithin(tx,wallet.id,{})),{status:400});
      assert.equal((await value(wallet.id)).balance.toString(),'1100');
    });
    await t.test('concurrent payments cannot exceed remaining allowance; retries debit once',async()=>{
      const a=await make(),b=await make();
      const results=await Promise.allSettled([grants.pay(app,a.id,{authorizationId:grant.id}),grants.pay(app,b.id,{authorizationId:grant.id})]);
      assert.equal(results.filter(x=>x.status==='fulfilled').length,1);
      concurrent=results[0].status==='fulfilled'?a:b;
      await grants.pay(app,concurrent.id,{authorizationId:grant.id});
      assert.equal((await db.paymentAuthorization.findUniqueOrThrow({where:{id:grant.id}})).used,200);
      assert.equal((await value(payer.id)).balance.toString(),'9800');
      assert.equal((await payments.get(a.id,payer.id)).status==='PENDING'||(await payments.get(b.id,payer.id)).status==='PENDING',true);
    });
    await t.test('a payment belongs to its application and grant belongs to its payer',async()=>{
      const other=(await grants.register(creator.id,{name:'other',walletId:wallet.id,returnUrl:'https://other.example/'})).application;
      const otherApp=await db.gameApplication.findUniqueOrThrow({where:{id:other.id}});
      const p=await payments.create(otherApp,{reference:randomUUID(),payerAuthId:payer.authUserId,stake:100,rewardLimit:100});
      await assert.rejects(grants.pay(otherApp,p.id,{authorizationId:grant.id}),{status:404});
      const foreign=await make({payerAuthId:'foreign-'+suffix});
      await assert.rejects(grants.pay(app,foreign.id,{authorizationId:grant.id}),{status:404});
    });
    await t.test('funded rewards do not issue money and release their reserve',async()=>{
      await payments.transition(first.id,app,'start');
      await payments.transition(first.id,app,'settle',250);
      await payments.transition(first.id,app,'settle',250);
      const entry=await db.transaction.findFirstOrThrow({where:{externalData:{path:['customData','gamePaymentId'],equals:first.id}},orderBy:{id:'desc'}});
      assert.equal(entry.amount.toString(),'250'); assert.equal(entry.issuedAmount.toString(),'0');
      assert.equal((await value(wallet.id)).reservedBalance.toString(),'500');
      assert.equal((await value(wallet.id)).balance.toString(),'950');
    });
    await t.test('refund restores both funded cash and allowance once',async()=>{
      await payments.transition(concurrent.id,app,'refund'); await payments.transition(concurrent.id,app,'refund');
      assert.equal((await db.paymentAuthorization.findUniqueOrThrow({where:{id:grant.id}})).used,100);
      assert.equal((await value(wallet.id)).reservedBalance.toString(),'0');
      const entry=await db.transaction.findFirstOrThrow({where:{kind:'REFUND'},orderBy:{id:'desc'}});
      assert.equal(entry.issuedAmount.toString(),'0');
    });
    await t.test('insufficient creator funds rolls back top-up and payer debit',async()=>{
      const p=await make({rewardLimit:5000}); const req=await request(p,500,grant.id);
      const before=await value(payer.id); const beforeGrant=await db.paymentAuthorization.findUniqueOrThrow({where:{id:grant.id}});
      await assert.rejects(grants.approve(payer.id,req.id,{}),{status:409});
      assert.equal((await value(payer.id)).balance.toString(),before.balance.toString());
      assert.deepEqual(await db.paymentAuthorization.findUniqueOrThrow({where:{id:grant.id}}),beforeGrant);
      assert.equal((await db.paymentAuthorizationRequest.findUniqueOrThrow({where:{id:req.id}})).approvedAt,null);
    });
    await t.test('top-up pays original payment atomically and is idempotent',async()=>{
      const p=await make(); const ref=randomUUID(); const data={reference:ref,paymentId:p.id,additionalAmount:300,authorizationId:grant.id};
      const req=await grants.request(app,data);
      assert.equal((await grants.request(app,data)).id,req.id);
      await assert.rejects(grants.request(app,{...data,additionalAmount:301}),{status:409});
      const results=await Promise.all([grants.approve(payer.id,req.id,{}),grants.approve(payer.id,req.id,{})]);
      assert.equal(results[0].authorization.totalLimit,500); assert.equal(results[1].authorization.used,200);
      assert.equal(results[0].authorization.perPaymentLimit,grant.perPaymentLimit);
      assert.equal(results[0].authorization.expiresAt.toISOString(),grant.expiresAt.toISOString());
      await payments.transition(p.id,app,'refund');
    });
    await t.test('expired payments cannot add allowance',async()=>{
      const p=await make(); const req=await request(p,200,grant.id);
      await db.gamePayment.update({where:{id:p.id},data:{expiresAt:new Date(0)}});
      await assert.rejects(grants.approve(payer.id,req.id,{}),{status:409});
      assert.equal((await db.paymentAuthorization.findUniqueOrThrow({where:{id:grant.id}})).totalLimit,500);
    });
    await t.test('revocation cannot be bypassed by an old request or a new payment',async()=>{
      const p=await make(); const req=await request(p,200,grant.id);
      await grants.revoke(payer.id,grant.id);
      await assert.rejects(grants.pay(app,p.id,{authorizationId:grant.id}),{status:409});
      await assert.rejects(grants.approve(payer.id,req.id,{}),{status:409});
      assert.equal((await grants.available(app,p.id)).ready,false);
    });
    if(process.env.RUN_POSTMAN==='1') await t.test('saved HTTP authorization contract',async()=>{
      const {spawn}=require('node:child_process');
      let output='';
      await new Promise((resolve,reject)=>{
        const child=spawn('postman',['collection','run','postman/collections/payment-authorizations','--env-var','baseUrl='+base,'--no-report-events']);
        child.stdout.on('data',chunk=>{output+=chunk;}); child.stderr.on('data',chunk=>{output+=chunk;});
        child.on('error',reject); child.on('exit',code=>code===0?resolve():reject(new Error('Postman failed: '+code+'\n'+output)));
      });
      require('node:fs').writeFileSync('.tmp/authorization-postman.log',output);
    });
  } finally {
    await http.close();
    const ids=[payer.id,stranger.id,creator.id,wallet.id];
    const apps=await db.gameApplication.findMany({where:{walletId:wallet.id},select:{id:true}});
    const appIds=apps.map(x=>x.id);
    await db.paymentAuthorizationRequest.deleteMany({where:{applicationId:{in:appIds}}});
    await db.paymentAuthorization.deleteMany({where:{applicationId:{in:appIds}}});
    await db.gamePayment.deleteMany({where:{applicationId:{in:appIds}}});
    await db.gameApplication.deleteMany({where:{id:{in:appIds}}});
    await db.transaction.deleteMany({where:{OR:[{senderUserId:{in:ids}},{recipientUserId:{in:ids}}]}});
    await db.user.deleteMany({where:{id:wallet.id}}); await db.user.deleteMany({where:{id:{in:ids}}});
    await db.$disconnect();
  }
});
