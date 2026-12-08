const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, randomBytes, createHash } = require('node:crypto');
const { PrismaService } = require('../dist/prisma/prisma.service');
const { UserService } = require('../dist/user/user.service');
const { GamePaymentService } = require('../dist/game/game-payment.service');

test('game payments preserve ownership and exactly-once money movement', async t => {
  assert.match(process.env.DATABASE_URL ?? '', /\/bank_games_test(?:_v6)?(?:\?|$)/, 'Only an isolated bank_games_test database is allowed');
  const db = new PrismaService();
  const users = new UserService(db);
  const service = new GamePaymentService(db, users);
  await db.gamePayment.deleteMany();
  await db.gameApplication.deleteMany();
  await db.transaction.deleteMany();
  await db.userAlias.deleteMany();
  await db.user.deleteMany({ where: { ownerId: { not: null } } });
  await db.user.deleteMany();
  const owner = await users.upsertUserByAuthIdentity('game-owner', null, 'ゲーム検証');
  const stranger = await users.upsertUserByAuthIdentity('game-stranger', null, '別の利用者');
  const bot = await db.user.create({ data: { role: 'BOT', branchName: 'ゲーム', accountNumber: '1000000' } });
  const key = randomBytes(48).toString('base64url');
  const app = await db.gameApplication.create({ data: { name: 'GridSpace test', walletId: bot.id, returnUrl: 'https://misskey.example/bubble-challenge', referenceParameter: 'challenge', apiKeyHash: createHash('sha256').update(key).digest('hex') } });
  const otherApp = await db.gameApplication.create({ data: { name: 'Another game', walletId: bot.id, returnUrl: 'https://other.example/', apiKeyHash: 'other-key' } });
  const make = (overrides = {}) => service.create(app, { reference: randomUUID(), payerAuthId: 'game-owner', stake: 200, rewardLimit: 1020, ...overrides });
  const balance = async id => Number((await db.user.findUniqueOrThrow({ where: { id } })).balance);
  try {
    await db.user.update({ where: { id: owner.id }, data: { balance: 5000 } });
    await t.test('legacy intents retain their callback and use the registered service name', async () => {
      const payment = await make();
      assert.equal(payment.title, app.name);
      assert.equal(payment.description, null);
      assert.equal(new URL(payment.returnUrl).searchParams.get('challenge'), payment.reference);
      assert.equal(new URL(payment.returnUrl).searchParams.has('reference'), false);
    });
    await t.test('new applications default to a generic callback parameter', async () => {
      const payment = await service.create(otherApp, { reference: randomUUID(), payerAuthId: 'game-owner', stake: 100, rewardLimit: 100 });
      assert.equal(new URL(payment.returnUrl).searchParams.get('reference'), payment.reference);
      assert.equal(new URL(payment.returnUrl).searchParams.has('challenge'), false);
    });
    await t.test('payment titles and descriptions are immutable and used in the ledger', async () => {
      const input = { reference: randomUUID(), title: '  季節大会 エントリー  ', description: '参加条件\r\n参加は1回です。' };
      const payment = await make(input);
      assert.equal(payment.title, '季節大会 エントリー');
      assert.equal(payment.description, '参加条件\n参加は1回です。');
      assert.equal((await make({ ...input, title: payment.title, description: payment.description })).id, payment.id);
      await assert.rejects(make({ ...input, title: '別の支払い' }), { status: 409 });
      await assert.rejects(make({ ...input, description: '変更後の条件' }), { status: 409 });
      await service.approve(payment.id, owner.id, {});
      const ledger = await db.transaction.findFirstOrThrow({ where: { senderUserId: owner.id }, orderBy: { id: 'desc' } });
      assert.equal(ledger.externalData.memo, '季節大会 エントリー 参加費');
      await service.transition(payment.id, app, 'refund');
      assert.equal(await balance(owner.id), 5000);
    });
    await t.test('metadata rejects oversized or hidden controls and accepts Unicode titles', async () => {
      for (const title of ['', ' ', 'line\nbreak', 'tab\tname', '\u0000', 'hidden\u0085control', 'line\u2028break', 'あ'.repeat(121), null, 42]) {
        await assert.rejects(make({ title }), { status: 400 });
      }
      for (const description of ['x'.repeat(2001), 'hidden\u0007control', 'hidden\u0085control', null, 42]) {
        await assert.rejects(make({ description }), { status: 400 });
      }
      const payment = await make({ title: '🎮'.repeat(120), description: 'x'.repeat(2000) });
      assert.equal(Array.from(payment.title).length, 120);
      assert.equal((await make({ description: ' ' })).description, null);
    });
    await t.test('pair bonuses require explicit application permission and retain immutable terms', async () => {
      await assert.rejects(make({ bonusPercent: 25 }), { status: 400 });
      const bonusApp = await db.gameApplication.update({ where: { id: app.id }, data: { maxBonusPercent: 25 } });
      const reference = randomUUID();
      const input = { reference, payerAuthId: 'game-owner', stake: 200, rewardLimit: 1000, bonusPercent: 25 };
      const p = await service.create(bonusApp, input);
      assert.equal(p.bonusPercent, 25);
      await assert.rejects(service.create(bonusApp, { ...input, bonusPercent: 0 }), { status: 409 });
      await service.approve(p.id, owner.id, {});
      await service.transition(p.id, bonusApp, 'start');
      await assert.rejects(service.transition(p.id, bonusApp, 'settle', 1001, 1), { status: 400 });
      await assert.rejects(service.transition(p.id, bonusApp, 'settle', 0, -1), { status: 400 });
      const before = await balance(owner.id);
      const result = await service.transition(p.id, bonusApp, 'settle', 1000, 3000);
      assert.equal(result.payout, 151000); // Bonus pairs have no gameplay or application-total cap.
      assert.equal(await balance(owner.id), before + 151000);
      await service.transition(p.id, bonusApp, 'settle', 1000, 3000);
      assert.equal(await balance(owner.id), before + 151000);
      await assert.rejects(service.transition(p.id, bonusApp, 'settle', 950, 3001), { status: 409 });
      const quarter = await service.create(bonusApp, { reference: randomUUID(), payerAuthId: 'game-owner', stake: 1, rewardLimit: 5, bonusPercent: 25 });
      await service.approve(quarter.id, owner.id, {});
      await service.transition(quarter.id, bonusApp, 'start');
      assert.equal((await service.transition(quarter.id, bonusApp, 'settle', 0, 1)).payout, 0.25);
      for (const percent of [1, 5]) for (const stake of [100, 119, 200, 500]) {
        const clear = await service.create(bonusApp, { reference: randomUUID(), payerAuthId: 'game-owner', stake, rewardLimit: stake * 5, bonusPercent: percent });
        await service.approve(clear.id, owner.id, {});
        await service.transition(clear.id, bonusApp, 'start');
        const before = await balance(owner.id);
        const result = await service.transition(clear.id, bonusApp, 'settle', 0, 11);
        assert.equal(result.payout, Math.floor(stake * percent / 100) * 11);
        assert.equal(Number.isInteger(result.payout), true);
        await service.transition(clear.id, bonusApp, 'settle', 0, 11);
        assert.equal(await balance(owner.id), before + result.payout);
        await assert.rejects(service.transition(clear.id, bonusApp, 'settle', 0, 12), { status: 409 });
      }
      // Keep the historical cases below independent from this new reward fixture.
      await db.transaction.deleteMany();
      await db.user.update({ where: { id: owner.id }, data: { balance: 5000 } });
      await db.user.update({ where: { id: bot.id }, data: { balance: 0 } });
    });
    await t.test('keys are scoped, hashed and revocable', async () => {
      assert.equal((await service.authenticate(`Bearer ${key}`)).id, app.id);
      await assert.rejects(service.authenticate('Bearer invalid'), { status: 401 });
      await db.gameApplication.update({ where: { id: app.id }, data: { enabled: false } });
      await assert.rejects(service.authenticate(`Bearer ${key}`), { status: 401 });
      await db.gameApplication.update({ where: { id: app.id }, data: { enabled: true } });
    });
    await t.test('concurrent creation shares one immutable reference', async () => {
      const reference = randomUUID();
      const payments = await Promise.all(Array.from({ length: 10 }, () => make({ reference })));
      assert.equal(new Set(payments.map(p => p.id)).size, 1);
      await assert.rejects(make({ reference, stake: 500 }), { status: 409 });
      assert.equal((await db.gamePayment.count({ where: { reference } })), 1);
    });
    await t.test('read and approval reject a different owner or application', async () => {
      const p = await make();
      await assert.rejects(service.get(p.id, stranger.id), { status: 404 });
      await assert.rejects(service.get(p.id, undefined, otherApp), { status: 404 });
      await assert.rejects(service.approve(p.id, stranger.id, {}), { status: 404 });
      await assert.rejects(service.transition(p.id, otherApp, 'start'), { status: 404 });
      assert.equal(await balance(owner.id), 5000);
    });
    await t.test('repeated approval debits only once and returns no key', async () => {
      const p = await make();
      await Promise.all(Array.from({ length: 12 }, () => service.approve(p.id, owner.id, {})));
      assert.equal(await balance(owner.id), 4800);
      assert.equal(await balance(bot.id), 0);
      const paidEntry = await db.transaction.findFirstOrThrow({ where: { senderUserId: owner.id } });
      assert.equal(paidEntry.burnedAmount.toString(), '200');
      assert.equal(paidEntry.recipientUserId, bot.id);
      assert.equal(await db.transaction.count(), 1);
      const response = await service.get(p.id, owner.id);
      assert.equal(response.status, 'PAID');
      assert.equal(JSON.stringify(response).includes(key), false);
      assert.equal(JSON.stringify(response).includes('apiKeyHash'), false);
    });
    await t.test('unpaid games cannot start or settle', async () => {
      const p = await make();
      await assert.rejects(service.transition(p.id, app, 'start'), { status: 409 });
      await assert.rejects(service.transition(p.id, app, 'settle', 200), { status: 409 });
    });
    await t.test('insufficient funds and expired approvals have no side effects', async () => {
      const p = await make({ stake: 10000, rewardLimit: 10000 });
      const before = await db.transaction.count();
      await assert.rejects(service.approve(p.id, owner.id, {}), { status: 400 });
      assert.equal((await service.get(p.id, owner.id)).status, 'PENDING');
      assert.equal(await db.transaction.count(), before);
      await db.gamePayment.update({ where: { id: p.id }, data: { expiresAt: new Date(0) } });
      await assert.rejects(service.approve(p.id, owner.id, {}), { status: 409 });
    });
    await t.test('BOT issues a reward once, with an immutable bounded amount', async () => {
      const p = await make();
      await service.approve(p.id, owner.id, {});
      await service.transition(p.id, app, 'start');
      await assert.rejects(service.transition(p.id, app, 'settle', 1021), { status: 400 });
      await assert.rejects(service.transition(p.id, app, 'settle', -1), { status: 400 });
      const before = await balance(owner.id);
      const botBefore = await balance(bot.id);
      await Promise.all(Array.from({ length: 12 }, () => service.transition(p.id, app, 'settle', 407)));
      assert.equal(await balance(owner.id), before + 407);
      assert.equal(await balance(bot.id), botBefore, 'BOT issuance does not require a bankroll');
      await assert.rejects(service.transition(p.id, app, 'settle', 408), { status: 409 });
      await assert.rejects(service.transition(p.id, app, 'refund'), { status: 409 });
    });
    await t.test('zero-annihilation fragments can be settled to the original extra wallet', async () => {
      const extra = await users.createOwnedAccount(owner.id, { accountName: '追加口座', branchName: 'テスト' });
      await db.user.update({ where: { id: extra.id }, data: { balance: 200 } });
      const p = await make();
      await service.approve(p.id, owner.id, { accountId: extra.id });
      await service.transition(p.id, app, 'start');
      await service.transition(p.id, app, 'settle', 7);
      assert.equal(await balance(extra.id), 7);
      assert.equal((await db.gamePayment.findUniqueOrThrow({ where: { id: p.id } })).payerId, extra.id);
    });
    await t.test('a zero reward completes without a zero-value transaction', async () => {
      const p = await make();
      await service.approve(p.id, owner.id, {});
      await service.transition(p.id, app, 'start');
      const before = await db.transaction.count();
      await service.transition(p.id, app, 'settle', 0);
      assert.equal(await db.transaction.count(), before);
      assert.equal((await service.get(p.id, owner.id)).status, 'SETTLED');
    });
    await t.test('refunds restore only the original fee and cannot race a reward', async () => {
      const p = await make();
      const before = await balance(owner.id);
      await service.approve(p.id, owner.id, {});
      await service.transition(p.id, app, 'start');
      await Promise.all(Array.from({ length: 8 }, () => service.transition(p.id, app, 'refund')));
      assert.equal(await balance(owner.id), before);
      assert.equal(await balance(bot.id), 0);
      const refundEntries = await db.transaction.findMany({ where: { kind: 'REFUND', recipientUserId: owner.id } });
      const refund = refundEntries.filter(entry => entry.externalData.customData.gamePaymentId === p.id);
      assert.equal(refund.length, 1);
      assert.equal(refund[0].issuedAmount.toString(), String(p.stake));
      await assert.rejects(service.transition(p.id, app, 'settle', 1020), { status: 409 });
      const raced = await make();
      await service.approve(raced.id, owner.id, {});
      await service.transition(raced.id, app, 'start');
      const results = await Promise.allSettled([service.transition(raced.id, app, 'settle', 407), service.transition(raced.id, app, 'refund')]);
      assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    });
    await t.test('approval checks the exact bank origin', async () => {
      process.env.BANK_PUBLIC_ORIGIN = 'https://bank.example';
      service.checkOrigin('https://bank.example');
      assert.throws(() => service.checkOrigin('https://evil.example'), { status: 403 });
      assert.throws(() => service.checkOrigin(undefined), { status: 403 });
    });
    await t.test('cancellation cannot race a debit or cancel an already paid entry', async () => {
      const pending = await make();
      const before = await balance(owner.id);
      assert.equal((await service.transition(pending.id, app, 'cancel')).status, 'CANCELLED');
      await assert.rejects(service.approve(pending.id, owner.id, {}), { status: 409 });
      assert.equal(await balance(owner.id), before);
      const raced = await make();
      await Promise.allSettled([service.approve(raced.id, owner.id, {}), service.transition(raced.id, app, 'cancel')]);
      const state = await service.get(raced.id, owner.id);
      assert.ok(['CANCELLED', 'PAID'].includes(state.status));
      assert.equal(await balance(owner.id), before - (state.status === 'PAID' ? 200 : 0));
      if (state.status === 'PAID') {
        assert.equal((await service.transition(raced.id, app, 'cancel')).status, 'PAID');
        await service.transition(raced.id, app, 'refund');
      }
    });
  } finally { await db.$disconnect(); }
});
