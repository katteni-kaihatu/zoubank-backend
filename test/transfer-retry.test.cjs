require('reflect-metadata');
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, createHash } = require('node:crypto');
const { mkdirSync, writeFileSync } = require('node:fs');
const { Module } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { PrismaService } = require('../dist/prisma/prisma.service');
const { UserService } = require('../dist/user/user.service');
const { ApiKeyService } = require('../dist/user/api-key.service');
const {
  TransactionController,
} = require('../dist/transaction/transaction.controller');
const {
  TransactionService,
} = require('../dist/transaction/transaction.service');

test('optional transfer keys on the real HTTP API and PostgreSQL', async (t) => {
  assert.match(process.env.DATABASE_URL ?? '', /\/bank_kana_test(?:\?|$)/);
  const db = new PrismaService();
  const users = new UserService(db);
  const keys = new ApiKeyService(db, users);
  const branchName = randomUUID();
  const legacy = randomUUID();
  const account = (n, options = {}) =>
    db.user.create({
      data: {
        branchName,
        accountNumber: String(1000000 + n),
        ...options,
      },
    });
  const bot = await account(1, {
    role: 'BOT',
    APITokenHash: createHash('sha256').update(legacy).digest('hex'),
  });
  const other = await account(2, { role: 'BOT' });
  const player = await account(3);
  const key = await keys.create(bot.id, bot.id, {
    name: 'transfer test',
    scopes: ['transfer:write'],
  });
  const second = await keys.create(other.id, other.id, {
    name: 'second',
    scopes: ['transfer:write'],
  });
  class TestModule {}
  Module({
    controllers: [TransactionController],
    providers: [
      { provide: UserService, useValue: users },
      { provide: ApiKeyService, useValue: keys },
      { provide: TransactionService, useValue: new TransactionService(db) },
    ],
  })(TestModule);
  const http = await NestFactory.create(TestModule, { logger: false });
  http.use((req, _res, next) => {
    req.session = req.headers['x-test-user']
      ? { user: { id: req.headers['x-test-user'] } }
      : {};
    next();
  });
  await http.listen(0, '127.0.0.1');
  t.after(async () => {
    await http.close();
    const ids = [bot.id, other.id, player.id];
    await db.transaction.deleteMany({ where: { senderUserId: { in: ids } } });
    await db.user.deleteMany({ where: { id: { in: ids } } });
    await db.$disconnect();
  });
  const base = await http.getUrl();
  const pay = async (body, token = key.secret) => {
    const res = await fetch(base + '/transaction', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + token,
      },
      body: JSON.stringify({
        amount: 600,
        recipientId: 'account:' + player.id,
        ...body,
      }),
    });
    return { status: res.status, ...(await res.json()) };
  };
  const balance = async () =>
    Number(
      (await db.user.findUniqueOrThrow({ where: { id: player.id } })).balance,
    );
  await t.test(
    'old tokens and customTransactionId still create separate transfers',
    async () => {
      const old = { amount: 1, customData: { customTransactionId: 'same' } };
      const a = await pay(old, legacy);
      const b = await pay(old, legacy);
      assert.equal(a.status, 201);
      assert.equal(b.status, 201);
      assert.notEqual(a.transactionId, b.transactionId);
      assert.equal(await balance(), 2);
    },
  );
  const body = {
    idempotencyKey: 'kana:' + randomUUID(),
    memo: 'test',
    customData: { a: 1, b: 2 },
  };
  await t.test(
    'concurrent requests and later retries share one receipt',
    async () => {
      const results = await Promise.all(
        Array.from({ length: 8 }, () => pay(body)),
      );
      assert.equal(results[0].status, 201);
      for (const result of results) assert.deepEqual(result, results[0]);
      assert.deepEqual(
        await pay({ ...body, amount: '600.00', customData: { b: 2, a: 1 } }),
        results[0],
      );
      assert.equal(await balance(), 602);
    },
  );
  await t.test(
    'another sender or puzzle can independently pay the same amount',
    async () => {
      assert.equal((await pay(body, second.secret)).status, 201);
      assert.equal(
        (await pay({ ...body, idempotencyKey: 'kana:' + randomUUID() })).status,
        201,
      );
      assert.equal(await balance(), 1802);
    },
  );
  await t.test('conflicts and invalid inputs never move money', async () => {
    for (const change of [
      { amount: 100 },
      { recipientId: other.id },
      { memo: 'changed' },
      { customData: {} },
    ]) {
      assert.equal((await pay({ ...body, ...change })).status, 409);
    }
    for (const idempotencyKey of [null, 1, '', ' ', 'a'.repeat(129)]) {
      assert.equal((await pay({ idempotencyKey })).status, 400);
    }
    assert.equal(await balance(), 1802);
  });
  await t.test('authentication is checked again on every replay', async () => {
    await keys.revoke(bot.id, bot.id, key.id);
    assert.equal((await pay(body)).status, 401);
  });
  await t.test('Postman transfer retry contract', async () => {
    const { spawn } = require('node:child_process');
    let output = '';
    const code = await new Promise((resolve, reject) => {
      const child = spawn('postman', [
        'collection',
        'run',
        'postman/collections/transfer-retry',
        '--env-var',
        'baseUrl=' + base,
        '--env-var',
        'actor=' + bot.id,
        '--env-var',
        'recipientId=' + player.id,
        '--env-var',
        'requestKey=' + randomUUID(),
        '--no-report-events',
      ]);
      child.on('error', reject);
      child.stdout.on('data', (chunk) => {
        output += chunk;
      });
      child.stderr.on('data', (chunk) => {
        output += chunk;
      });
      child.on('close', resolve);
    });
    mkdirSync('.tmp', { recursive: true });
    writeFileSync('.tmp/transfer-retry.log', output);
    assert.equal(code, 0, output);
    assert.equal(await balance(), 1862);
  });
});
