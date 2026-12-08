const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
const { PrismaClient } = require('@prisma/client');

test('BOT migration burns legacy balances without altering user balances or their transfer history', async () => {
  assert.match(process.env.DATABASE_URL ?? '', /127\.0\.0\.1:55435\/bank_bot_migration_test(?:\?|$)/);
  const db = new PrismaClient();
  try {
    await db.bankAdminAction.deleteMany(); await db.botRoleRequest.deleteMany(); await db.accountApiKey.deleteMany();
    await db.gamePayment.deleteMany(); await db.gameApplication.deleteMany(); await db.transaction.deleteMany();
    await db.userAlias.deleteMany(); await db.user.deleteMany({where:{ownerId:{not:null}}}); await db.user.deleteMany();
    const user = await db.user.create({data:{id:'migration-user',role:'USER',balance:'20.25',branchName:'test',accountNumber:'1000001'}});
    const bot = await db.user.create({data:{id:'migration-bot',role:'BOT',balance:'5700',branchName:'test',accountNumber:'1000002'}});
    const admin = await db.user.create({data:{id:'migration-admin',role:'ADMIN',balance:'10',branchName:'test',accountNumber:'1000003'}});
    const old = await db.transaction.create({data:{amount:100,senderUserId:user.id,recipientUserId:bot.id,externalData:{memo:'original fee'}}});
    const app = await db.gameApplication.create({data:{name:'legacy application',apiKeyHash:'migration-only',walletId:bot.id,returnUrl:'https://example.test/'}});
    const payment = await db.gamePayment.create({data:{applicationId:app.id,reference:'legacy-payment',payerAuthId:'legacy-owner',payerId:user.id,stake:100,rewardLimit:500,status:'STARTED',expiresAt:new Date(0)}});
    await db.$executeRawUnsafe('ALTER TABLE "Transaction" DROP COLUMN kind, DROP COLUMN "issuedAmount", DROP COLUMN "burnedAmount"');
    execFileSync('docker.exe', ['exec','-i','zoubank-local-dev-db-1','psql','-v','ON_ERROR_STOP=1','-U','zoubank_dev','-d','bank_bot_migration_test'], {input:readFileSync('prisma/migrations/20261208194942_balance_free_bots/migration.sql'),stdio:['pipe','pipe','pipe'],windowsHide:true});
    assert.equal((await db.user.findUniqueOrThrow({where:{id:user.id}})).balance.toString(),'20.25');
    assert.equal((await db.user.findUniqueOrThrow({where:{id:admin.id}})).balance.toString(),'10');
    assert.equal((await db.user.findUniqueOrThrow({where:{id:bot.id}})).balance.toString(),'0');
    const history = await db.transaction.findUniqueOrThrow({where:{id:old.id}});
    assert.equal(history.amount.toString(),'100'); assert.equal(history.recipientUserId,bot.id); assert.deepEqual(history.externalData,{memo:'original fee'});
    const burns=await db.transaction.findMany({where:{kind:'BURN'}}); assert.equal(burns.length,1);
    assert.equal(burns[0].burnedAmount.toString(),'5700'); assert.equal(burns[0].recipientUserId,null);
    assert.equal((await db.bankAdminAction.findFirstOrThrow({where:{kind:'BURN_BALANCE'}})).transactionId,burns[0].id);
    const { GamePaymentService } = require('../dist/game/game-payment.service');
    const { UserService } = require('../dist/user/user.service');
    const service = new GamePaymentService(db,new UserService(db));
    await service.transition(payment.id,app,'refund');
    await service.transition(payment.id,app,'refund');
    assert.equal((await db.user.findUniqueOrThrow({where:{id:user.id}})).balance.toString(),'120.25');
    assert.equal((await db.user.findUniqueOrThrow({where:{id:bot.id}})).balance.toString(),'0');
    assert.equal(await db.transaction.count({where:{kind:'REFUND',recipientUserId:user.id}}),1);
  } finally { await db.$disconnect(); }
});
