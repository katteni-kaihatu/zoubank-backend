const test = require('node:test');
const assert = require('node:assert/strict');
const {Prisma} = require('@prisma/client');
const {PrismaService} = require('../dist/prisma/prisma.service');
const {UserService} = require('../dist/user/user.service');
const {TransactionService} = require('../dist/transaction/transaction.service');
const {TransactionController} = require('../dist/transaction/transaction.controller');

test('multiple owned wallets with PostgreSQL', async t => {
  assert.match(process.env.DATABASE_URL ?? '', /\/bank_test(?:\?|$)/, 'Only the isolated bank_test database is allowed');
  const prisma = new PrismaService();
  await prisma.userAlias.deleteMany();
  await prisma.transaction.deleteMany();
  await prisma.user.deleteMany({where:{ownerId:{not:null}}});
  await prisma.user.deleteMany();
  const users = new UserService(prisma);
  const transfers = new TransactionController(users, new TransactionService(prisma));
  try {
    const main = await users.upsertUserByAuthIdentity('owner-a', null, '山田ここあ');
    const other = await users.upsertUserByAuthIdentity('owner-b', null, '別の利用者');
    const extra = await users.createOwnedAccount(main.id,{accountName:'貯金用',branchName:'本店',accountNumber:'0012345'});
    const second = await users.createOwnedAccount(main.id,{accountName:'買い物用',branchName:'別支店',accountNumber:'0012345'});
    await t.test('keeps separate balances and names, permits same number at different branches', async () => {
      assert.equal(extra.ownerId,main.id);
      assert.equal(extra.authUserId,null);
      assert.equal(extra.balance.toString(),'0');
      assert.equal(second.accountNumber,extra.accountNumber);
      assert.deepEqual((await users.listAccounts(main.id)).map(x=>x.id),[main.id,extra.id,second.id]);
      await users.updateOwnedAccount(main.id,main.id,{accountName:'山田のメイン口座'});
      assert.equal((await users.upsertUserByAuthIdentity('owner-a',null,'Auth側の別名')).accountName,'山田のメイン口座');
    });
    await t.test('validates names and all mutable fields on the server', async () => {
      for (const accountName of ['象🐘','改行\n名義','偽装\u202e名義','a'.repeat(41),'   ']) {
        await assert.rejects(users.updateOwnedAccount(main.id,extra.id,{accountName}),{status:400});
      }
      await assert.rejects(users.updateOwnedAccount(main.id,extra.id,{balance:99999}),{status:400});
      assert.equal((await users.updateOwnedAccount(main.id,extra.id,{accountName:'あ'.repeat(40)})).accountName,'あ'.repeat(40));
      await users.updateOwnedAccount(main.id,extra.id,{accountName:'貯金用'});
    });
    await t.test('does not allow another owner to read, rename, or debit a wallet', async () => {
      await assert.rejects(users.getOwnedAccount(other.id,extra.id),{status:404});
      await assert.rejects(users.updateOwnedAccount(other.id,extra.id,{accountName:'盗用'}),{status:404});
      await assert.rejects(transfers.createTransaction({user:{id:other.id}},undefined,{senderId:extra.id,recipientId:other.id,amount:'1'}),{status:403});
    });
    await t.test('database and API reject duplicate branch-number pairs, including concurrent creation', async () => {
      await assert.rejects(users.createOwnedAccount(main.id,{accountName:'重複',branchName:'本店',accountNumber:'0012345'}),{status:409});
      await assert.rejects(prisma.user.create({data:{branchName:'本店',accountNumber:'0012345'}}),{code:'P2002'});
      const results = await Promise.allSettled([1,2].map(i=>users.createOwnedAccount(main.id,{accountName:`同時${i}`,branchName:'同時支店',accountNumber:'0054321'})));
      assert.equal(results.filter(x=>x.status==='fulfilled').length,1);
      assert.equal(results.filter(x=>x.status==='rejected')[0].reason.status,409);
    });
    await t.test('resolves a branch and number read-only with no private fields', async () => {
      const count = await prisma.user.count();
      const found = await users.resolveAccount({branchName:'本店',accountNumber:'００１２３４５'});
      assert.deepEqual(Object.keys(found).sort(),['accountName','accountNumber','branchName','id','isMainAccount','matchedBy']);
      assert.equal(found.id,extra.id);
      await assert.rejects(users.resolveAccount({branchName:'不存在',accountNumber:'0000001'}),{status:404});
      assert.equal(await prisma.user.count(),count);
    });
    await t.test('pasted Auth IDs and verified aliases resolve only to the main account', async () => {
      const authId='82d3b871-1b3a-4b4f-9301-a034b7f3e640';
      await prisma.userAlias.create({data:{key:`auth:${authId}`,userId:main.id}});
      const resolved=await users.resolveAccount({recipient:authId});
      assert.equal(resolved.id,main.id);
      assert.equal(resolved.matchedBy,'kokoauth');
      assert.equal(resolved.isMainAccount,true);
      assert.deepEqual(await users.resolveAccount({recipient:`koko_${authId}`}),resolved);
      const before=await prisma.user.count();
      await assert.rejects(users.resolveAccount({recipient:'U-never-opened'}),{status:404});
      await assert.rejects(users.resolveAccount({recipient:'00000000-0000-4000-8000-000000000000'}),{status:404});
      assert.equal(await prisma.user.count(),before);
      await assert.rejects(users.resolveAccount({recipient:authId,id:extra.id}),{status:400});
    });
    await t.test('account numbers cannot be changed through either update API', async () => {
      for (const accountNumber of ['7654321',extra.accountNumber]) {
        await assert.rejects(users.updateOwnedAccount(main.id,extra.id,{accountNumber,accountName:'変更されない名前'}),{status:400});
      }
      await assert.rejects(users.updateUser(main.id,{accountNumber:'7654321'}),{status:400});
      const retained=await users.getOwnedAccount(main.id,extra.id);
      assert.equal(retained.accountNumber,extra.accountNumber);
      assert.equal(retained.accountName,'貯金用');
      assert.equal((await users.getOwnedAccount(main.id,main.id)).accountNumber,main.accountNumber);
    });
    await t.test('branches cannot be changed through either update API', async () => {
      for (const branchName of ['変更した支店',extra.branchName]) {
        await assert.rejects(users.updateOwnedAccount(main.id,extra.id,{branchName,accountName:'変更されない名前'}),{status:400});
      }
      await assert.rejects(users.updateUser(main.id,{branchName:'変更した支店'}),{status:400});
      const retained=await users.getOwnedAccount(main.id,extra.id);
      assert.equal(retained.branchName,extra.branchName);
      assert.equal(retained.accountName,'貯金用');
      assert.equal((await users.getOwnedAccount(main.id,main.id)).branchName,main.branchName);
    });
    await t.test('new receive links keep their target after account name changes', async () => {
      const link=`https://zoubank.resonite.love/send?account=${extra.id}`;
      await users.updateOwnedAccount(main.id,extra.id,{accountName:'新しい口座名義'});
      const resolved=await users.resolveAccount({recipient:link});
      assert.equal(resolved.id,extra.id);
      assert.equal(resolved.accountName,'新しい口座名義');
      assert.equal(resolved.branchName,extra.branchName);
      assert.equal(resolved.accountNumber,extra.accountNumber);
      assert.equal(resolved.isMainAccount,false);
      assert.equal((await users.resolveAccount({recipient:'本店 / 0012345'})).id,extra.id);
      await users.updateOwnedAccount(main.id,extra.id,{accountName:'貯金用'});
    });
    await t.test('transfers exact decimals between owned wallets by branch and number', async () => {
      await prisma.user.update({where:{id:main.id},data:{balance:'100.75'}});
      const receipt = await transfers.createTransaction({user:{id:main.id}},undefined,{senderId:main.id,recipient:{branchName:'本店',accountNumber:'0012345'},amount:'12.25',memo:'同一所有者'});
      assert.equal(receipt.message,'Transaction completed');
      assert.ok(Number.isInteger(receipt.transactionId) && receipt.transactionId > 0);
      const record = await prisma.transaction.findUniqueOrThrow({where:{id:receipt.transactionId}});
      assert.equal(record.senderUserId,main.id);
      assert.equal(record.recipientUserId,extra.id);
      assert.equal(record.amount.toString(),'12.25');
      assert.equal((await prisma.user.findUniqueOrThrow({where:{id:main.id}})).balance.toString(),'88.5');
      assert.equal((await prisma.user.findUniqueOrThrow({where:{id:extra.id}})).balance.toString(),'12.25');
      for (const amount of ['0','-1','NaN','Infinity','1e9']) await assert.rejects(transfers.createTransaction({user:{id:main.id}},undefined,{senderId:main.id,recipientId:extra.id,amount}),{status:400});
      await assert.rejects(transfers.createTransaction({user:{id:main.id}},undefined,{senderId:main.id,recipientId:main.id,amount:'1'}),{status:400});
    });
    await t.test('concurrent transfers cannot overdraw a wallet', async () => {
      const results = await Promise.allSettled([extra.id,second.id].map(recipientId=>transfers.createTransaction({user:{id:main.id}},undefined,{senderId:main.id,recipientId,amount:'80'})));
      assert.equal(results.filter(x=>x.status==='fulfilled').length,1);
      assert.equal(results.filter(x=>x.status==='rejected')[0].reason.status,400);
      assert.equal((await prisma.user.findUniqueOrThrow({where:{id:main.id}})).balance.toString(),'8.5');
    });
    await t.test('reconciliation keeps intentional additional wallets and all their funds', async () => {
      const a = await users.upsertUserByAuthIdentity('merge-main',null,'主名義');
      const b = await users.upsertUserByAuthIdentity('merge-duplicate',null,'仮名義');
      const child = await users.createOwnedAccount(b.id,{accountName:'残す口座',branchName:'併合支店',accountNumber:'7654321'});
      await prisma.user.update({where:{id:a.id},data:{balance:'5'}});
      await prisma.user.update({where:{id:child.id},data:{balance:'123.45'}});
      await users.reconcileAuthIdentity('merge-main',['merge-duplicate'],null,'変更名');
      const retained = await users.getOwnedAccount(a.id,child.id);
      assert.equal(retained.ownerId,a.id);
      assert.equal(retained.accountName,'残す口座');
      assert.equal(retained.balance.toString(),'123.45');
      assert.equal(await prisma.user.findUnique({where:{id:b.id}}),null);
    });
    await t.test('legacy bot tokens can credit Resonite recipients without debiting the bot', async () => {
      const {createHash}=require('node:crypto');
      const token='isolated-test-bot-token';
      const bot=await prisma.user.create({data:{id:'legacy-bot',resoniteUserId:'U-test-bot',role:'BOT',branchName:'テスト支店',accountNumber:'8765432',APITokenHash:createHash('sha256').update(token).digest('hex')}});
      const receipt = await transfers.createTransaction({},`Bearer ${token}`,{senderId:bot.resoniteUserId,recipientId:'U-new-legacy-recipient',amount:2.5,memo:'existing client'});
      const recipient=await users.getUserByResoniteUserId('U-new-legacy-recipient');
      const record = await prisma.transaction.findUniqueOrThrow({where:{id:receipt.transactionId}});
      assert.equal(receipt.message,'Transaction completed');
      assert.equal(record.senderUserId,bot.id);
      assert.equal(record.recipientUserId,recipient.id);
      assert.equal(record.amount.toString(),'2.5');
      assert.equal(recipient.balance.toString(),'2.5');
      assert.equal((await prisma.user.findUniqueOrThrow({where:{id:bot.id}})).balance.toString(),'0');
      await assert.rejects(transfers.createTransaction({},`Bearer ${token}`,{senderId:main.id,recipientId:recipient.id,amount:1}),{status:403});
      assert.equal((await users.getUserById(main.id)).balance.toString(),'8.5');
    });
  } finally { await prisma.$disconnect(); }
});
