require('reflect-metadata');
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const { NestFactory } = require('@nestjs/core');
const { Module } = require('@nestjs/common');
const session = require('express-session');
const { PrismaService } = require('../dist/prisma/prisma.service');
const { UserService } = require('../dist/user/user.service');
const { ApiKeyService } = require('../dist/user/api-key.service');
const { AccountsController } = require('../dist/user/accounts.controller');
const {
  AccountActivityController,
} = require('../dist/user/account-activity.controller');
const {
  AccountActivityService,
} = require('../dist/user/account-activity.service');
const { activityBuckets, tokyoDate } = require('../dist/user/account-activity');

test('account aggregates and cursor pages on real PostgreSQL', async (t) => {
  assert.match(
    process.env.DATABASE_URL ?? '',
    /\/bank_activity_test(?:\?|$)/,
    'Only the isolated bank_activity_test database is allowed',
  );
  delete process.env.ADMIN_API_TOKEN;
  class TestModule {}
  Module({
    controllers: [AccountsController, AccountActivityController],
    providers: [
      PrismaService,
      UserService,
      ApiKeyService,
      AccountActivityService,
    ],
  })(TestModule);
  const app = await NestFactory.create(TestModule, { logger: false });
  let previewReady = false;
  app.use(
    session({
      name: 'zoubank-session',
      secret: randomBytes(32).toString('hex'),
      resave: false,
      saveUninitialized: false,
    }),
  );
  // Fixture authentication is only present in this isolated test server, never in main.ts.
  app.use((req, _res, next) => {
    if (previewReady) req.session.user = { id: 'activity-owner' };
    else if (
      ['activity-owner', 'activity-other'].includes(req.headers['x-test-actor'])
    )
      req.session.user = { id: req.headers['x-test-actor'] };
    else req.session.user = undefined;
    next();
  });
  const db = app.get(PrismaService);
  await db.bankAdminAction.deleteMany();
  await db.botRoleRequest.deleteMany();
  await db.accountApiKey.deleteMany();
  await db.gamePayment.deleteMany();
  await db.gameApplication.deleteMany();
  await db.transaction.deleteMany();
  await db.userAlias.deleteMany();
  await db.user.deleteMany({ where: { ownerId: { not: null } } });
  await db.user.deleteMany();
  const today = tokyoDate(new Date());
  const midnight = Date.parse(today + 'T00:00:00+09:00');
  const at = (days) => new Date(midnight - days * 86400000);
  const huge = '9007199254740993.123456789012345678901234567891';
  let number = 1000000;
  const user = (id, extra = {}) =>
    db.user.create({
      data: {
        id,
        accountName: id,
        branchName: 'test',
        accountNumber: String(++number),
        createdAt: at(1500),
        ...extra,
      },
    });
  await user('activity-owner', { balance: huge });
  await user('activity-other');
  await user('activity-child', { ownerId: 'activity-owner', balance: '20' });
  await user('activity-bot', { ownerId: 'activity-owner', role: 'BOT' });
  await user('activity-empty', { ownerId: 'activity-owner', balance: '42' });
  const row = (amount, senderUserId, recipientUserId, createdAt, extra = {}) =>
    db.transaction.create({
      data: {
        amount,
        senderUserId,
        recipientUserId,
        createdAt,
        externalData: { memo: 'fixture' },
        ...extra,
      },
    });
  await row('0.2', 'activity-other', 'activity-owner', at(0));
  await row('0.1', 'activity-owner', 'activity-other', new Date(midnight - 1));
  await row(
    '0.000000000000000000000000000001',
    'activity-other',
    'activity-owner',
    at(0),
  );
  await row('500', 'activity-bot', 'activity-owner', at(1), {
    issuedAmount: '500',
  });
  await row('100', 'activity-owner', 'activity-bot', at(2), {
    burnedAmount: '100',
  });
  await row('5', 'activity-bot', 'activity-owner', at(3), {
    kind: 'REFUND',
    issuedAmount: '5',
  });
  await row('70', 'activity-bot', null, at(4), {
    kind: 'BURN',
    burnedAmount: '70',
  });
  await row('10', 'activity-other', 'activity-owner', at(1499));
  await db.transaction.createMany({
    data: Array.from({ length: 2000 }, (_, index) => ({
      amount: '0.01',
      senderUserId: 'activity-other',
      recipientUserId: 'activity-child',
      createdAt: at(index % 1400),
      externalData: {},
    })),
  });
  await app.listen(53453, '127.0.0.1');
  const request = async (path, actor = 'activity-owner', token) => {
    const res = await fetch('http://127.0.0.1:53453' + path, {
      headers: {
        ...(actor ? { 'X-Test-Actor': actor } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    });
    return { status: res.status, body: await res.json() };
  };
  try {
    await t.test(
      'daily decimal totals, midnight boundary and reconciled balance',
      async () => {
        const { status, body } = await request(
          '/accounts/activity-owner/activity?period=7',
        );
        assert.equal(status, 200);
        assert.equal(body.buckets.length, 7);
        assert.equal(body.incoming, '505.200000000000000000000000000001');
        assert.equal(body.outgoing, '100.1');
        assert.equal(body.count, 6);
        assert.equal(body.closingBalance, huge);
        assert.equal(body.buckets.at(-1).balance, huge);
        assert.equal(
          body.buckets.at(-1).incoming,
          '0.200000000000000000000000000001',
        );
        assert.equal(body.buckets.at(-2).outgoing, '0.1');
        assert.equal(
          body.openingBalance,
          '9007199254740588.02345678901234567890123456789',
        );
        assert(!JSON.stringify(body).includes('APITokenHash'));
      },
    );
    await t.test(
      'BOT gross flow, refunds, BURN exclusion and current month summary',
      async () => {
        const { body } = await request(
          '/accounts/activity-bot/activity?period=7',
        );
        assert.equal(body.incoming, '100');
        assert.equal(body.outgoing, '505');
        assert.equal(body.refunded, '5');
        assert.equal(body.paid, '500');
        assert.equal(body.paidCount, 1);
        assert.equal(body.burned, '170');
        assert.equal(body.closingBalance, '0');
        assert.equal(body.count, 4);
        const month = await request(
          '/accounts/activity-bot/activity?period=month',
        );
        assert.equal(month.status, 200);
        assert.equal(month.body.startDate, today.slice(0, 7) + '-01');
      },
    );
    await t.test(
      'all-time is bounded and totals still include every transaction',
      async () => {
        const started = performance.now();
        const { body, status } = await request(
          '/accounts/activity-child/activity?period=all',
        );
        assert.equal(status, 200);
        assert.equal(body.granularity, 'month');
        assert(body.buckets.length < 181);
        assert.equal(body.count, 2000);
        assert.equal(body.incoming, '20');
        assert.equal(body.outgoing, '0');
        assert.equal(body.openingBalance, '0');
        assert.equal(body.buckets.at(-1).balance, '20');
        assert(JSON.stringify(body).length < 40000);
        console.log(
          `2,000-entry all-time aggregate: ${Math.round(performance.now() - started)} ms, ${body.buckets.length} buckets`,
        );
      },
    );
    await t.test(
      'empty histories remain flat and partial monthly buckets have exact ranges',
      async () => {
        const { body } = await request(
          '/accounts/activity-empty/activity?period=all',
        );
        assert.equal(body.count, 0);
        assert(
          body.buckets.every((b) => b.balance === '42' && b.incoming === '0'),
        );
        assert.equal(body.buckets[0].date, body.startDate);
        assert.equal(body.buckets.at(-1).endDate, today);
        for (const length of [1, 180, 181, 1260, 1261, 100000]) {
          const b = activityBuckets(tokyoDate(at(length - 1)), today);
          assert(b.buckets.length <= 181);
          assert.equal(b.buckets.at(-1).endDate, today);
        }
      },
    );
    await t.test(
      'weekly SQL buckets use floor and preserve calendar edges',
      async () => {
        await user('activity-weekly', {
          ownerId: 'activity-owner',
          createdAt: at(200),
          balance: '3',
        });
        await row('1', 'activity-other', 'activity-weekly', at(194));
        await row('2', 'activity-other', 'activity-weekly', at(193));
        const { body, status } = await request(
          '/accounts/activity-weekly/activity?period=all',
        );
        assert.equal(status, 200);
        assert.equal(body.granularity, 'week');
        assert.equal(body.buckets[0].incoming, '1');
        assert.equal(body.buckets[1].incoming, '2');
        assert.equal(body.buckets[0].endDate, tokyoDate(at(194)));
        assert.equal(body.buckets[1].date, tokyoDate(at(193)));
        assert.equal(body.buckets.at(-1).balance, '3');
      },
    );
    await t.test(
      'cursor pages have no duplicates when newer transactions arrive',
      async () => {
        const first = (
          await request('/accounts/activity-owner/transactions?limit=2')
        ).body;
        assert.equal(first.transactions.length, 2);
        assert(first.nextCursor);
        const inserted = await row(
          '1',
          'activity-other',
          'activity-owner',
          new Date(),
        );
        const second = (
          await request(
            `/accounts/activity-owner/transactions?limit=2&cursor=${first.nextCursor}`,
          )
        ).body;
        assert(
          second.transactions.every(
            (x) => x.id < first.nextCursor && x.id !== inserted.id,
          ),
        );
        assert(
          !first.transactions.some((a) =>
            second.transactions.some((b) => a.id === b.id),
          ),
        );
        const all = [];
        let cursor;
        do {
          const page = (
            await request(
              '/accounts/activity-owner/transactions?limit=2' +
                (cursor ? `&cursor=${cursor}` : ''),
            )
          ).body;
          all.push(...page.transactions);
          cursor = page.nextCursor;
        } while (cursor);
        assert.equal(all.length, 8);
        assert.equal(new Set(all.map((x) => x.id)).size, 8);
        const small = all.find((x) => x.amount.startsWith('0.000'));
        assert.equal(small.amount, '0.000000000000000000000000000001');
        assert.deepEqual(Object.keys(small.sender).sort(), [
          'accountName',
          'accountNumber',
          'branchName',
          'displayName',
          'id',
          'resoniteUserId',
        ]);
        const incoming = (
          await request(
            '/accounts/activity-owner/transactions?direction=incoming',
          )
        ).body;
        assert(
          incoming.transactions.every(
            (x) => x.recipientUserId === 'activity-owner',
          ),
        );
      },
    );
    await t.test(
      'existing history response stays compatible, summary opts out',
      async () => {
        const old = await request('/accounts/activity-owner');
        assert.equal(old.status, 200);
        assert(Array.isArray(old.body.incomingTransfers));
        const summary = await request(
          '/accounts/activity-owner?includeHistory=false',
        );
        assert.equal(summary.body.incomingTransfers, undefined);
        assert.equal(summary.body.outgoingTransfers, undefined);
        assert.equal(
          (await request('/accounts/activity-owner?includeHistory=oops'))
            .status,
          400,
        );
      },
    );
    await t.test(
      'authentication, ownership, scopes and bad pagination are enforced',
      async () => {
        for (const route of ['activity', 'transactions']) {
          assert.equal(
            (await request('/accounts/activity-owner/' + route, null)).status,
            401,
          );
          assert.equal(
            (
              await request(
                '/accounts/activity-owner/' + route,
                'activity-other',
              )
            ).status,
            404,
          );
        }
        for (const query of [
          'limit=0',
          'limit=101',
          'limit=1.2',
          'limit=2&limit=3',
          'cursor=-1',
          'cursor=2147483648',
          'direction=oops',
          'foo=1',
        ])
          assert.equal(
            (await request('/accounts/activity-owner/transactions?' + query))
              .status,
            400,
            query,
          );
        for (const query of [
          'period=0',
          'period=365',
          'period=all&period=7',
          'foo=1',
        ])
          assert.equal(
            (await request('/accounts/activity-owner/activity?' + query))
              .status,
            400,
            query,
          );
        const keys = app.get(ApiKeyService);
        const read = await keys.create('activity-owner', 'activity-child', {
          name: 'read',
          scopes: ['account:read'],
        });
        const write = await keys.create('activity-owner', 'activity-child', {
          name: 'write',
          scopes: ['transfer:write'],
        });
        assert.equal(
          (
            await request(
              '/accounts/activity-child/activity',
              null,
              read.secret,
            )
          ).status,
          200,
        );
        assert.equal(
          (
            await request(
              '/accounts/activity-owner/activity',
              null,
              read.secret,
            )
          ).status,
          404,
        );
        assert.equal(
          (
            await request(
              '/accounts/activity-child/transactions',
              null,
              write.secret,
            )
          ).status,
          403,
        );
      },
    );
    if (process.env.RUN_POSTMAN === '1')
      await t.test(
        'saved Postman contract requests against local server',
        async () => {
          fs.mkdirSync('.tmp', { recursive: true });
          const output = fs.openSync('.tmp/account-activity-postman.txt', 'w');
          try {
            await new Promise((resolve, reject) => {
              const child = spawn(
                'postman',
                [
                  'collection',
                  'run',
                  'postman/collections/account-activity-contract',
                  '--no-report-events',
                ],
                {
                  shell: true,
                  windowsHide: true,
                  stdio: ['ignore', output, output],
                },
              );
              child.on('error', reject);
              child.on('exit', (code) =>
                code === 0
                  ? resolve()
                  : reject(
                      new Error(
                        `Postman exited ${code}; see .tmp/account-activity-postman.txt`,
                      ),
                    ),
              );
            });
          } finally {
            fs.closeSync(output);
          }
        },
      );
    if (process.env.ACTIVITY_PREVIEW === '1') {
      await db.user.update({
        where: { id: 'activity-owner' },
        data: { balance: '17731.5', accountName: '表示確認用のメイン口座' },
      });
      console.log(
        'Local synthetic account API ready at http://127.0.0.1:53453',
      );
      previewReady = true;
      await new Promise(() => {});
    }
  } finally {
    await app.close();
  }
});
