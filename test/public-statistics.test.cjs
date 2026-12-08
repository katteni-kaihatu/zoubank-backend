require('reflect-metadata');
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const { NestFactory } = require('@nestjs/core');
const {
  Module,
  Controller,
  Get,
  UnauthorizedException,
} = require('@nestjs/common');
const { PrismaService } = require('../dist/prisma/prisma.service');
const {
  PublicStatisticsService,
} = require('../dist/statistics/public-statistics.service');
const {
  PublicStatisticsController,
} = require('../dist/statistics/public-statistics.controller');
const { tokyoDate } = require('../dist/user/account-activity');

test('public statistics on isolated PostgreSQL', async (t) => {
  assert.match(
    process.env.DATABASE_URL ?? '',
    /\/bank_statistics_test(?:\?|$)/,
  );
  class AccountsFixture {
    list() {
      throw new UnauthorizedException();
    }
  }
  Controller('accounts')(AccountsFixture);
  Get()(
    AccountsFixture.prototype,
    'list',
    Object.getOwnPropertyDescriptor(AccountsFixture.prototype, 'list'),
  );
  class TestModule {}
  Module({
    controllers: [PublicStatisticsController, AccountsFixture],
    providers: [PrismaService, PublicStatisticsService],
  })(TestModule);
  const app = await NestFactory.create(TestModule, { logger: false });
  const db = app.get(PrismaService);
  const cutoff = Date.parse(tokyoDate(new Date()) + 'T00:00:00+09:00');
  const at = (days) => new Date(cutoff - days * 86400000);
  await db.transaction.deleteMany();
  await db.user.deleteMany({ where: { ownerId: { not: null } } });
  await db.user.deleteMany();
  const originalMigration =
    await db.$queryRaw`SELECT migration_name, finished_at FROM _prisma_migrations WHERE migration_name IN ('20261208194942_balance_free_bots','20261208031000_multiple_accounts')`;
  await db.$executeRaw`UPDATE _prisma_migrations SET finished_at=${new Date(at(100).getTime() + 1000)} WHERE migration_name='20261208194942_balance_free_bots'`;
  await db.$executeRaw`UPDATE _prisma_migrations SET finished_at=${at(125)} WHERE migration_name='20261208031000_multiple_accounts'`;
  for (const [id, role, age, balance, ownerId] of [
    ['private-alice', 'USER', 120, '1000.3', null],
    ['private-bob', 'USER', 115, '0', null],
    ['private-child', 'USER', 3, '0', 'private-alice'],
    ['private-today', 'USER', 0, '0', null],
    ['private-bot', 'BOT', 120, '0', null],
    ['private-admin', 'ADMIN', 120, '0', null],
  ])
    await db.user.create({
      data: {
        id,
        role,
        createdAt: at(age),
        balance,
        ownerId,
        accountName: 'Private account',
        branchName: 'Private branch',
        accountNumber: id,
        authUserId: ownerId ? null : `private-auth-${id}`,
      },
    });
  const row = (amount, age, extra = {}) =>
    db.transaction.create({
      data: {
        amount,
        createdAt: at(age),
        senderUserId: 'private-alice',
        recipientUserId: 'private-bob',
        externalData: { memo: 'PRIVATE-MEMO', secret: 'DO-NOT-EXPOSE' },
        ...extra,
      },
    });
  await row('50', 110);
  await row('10.2', 2);
  await row('5', 3, { recipientUserId: 'private-bot', burnedAmount: '5' });
  await row('2', 3, {
    senderUserId: 'private-bot',
    kind: 'REFUND',
    issuedAmount: '2',
  });
  await row('10', 4, {
    senderUserId: 'private-bot',
    recipientUserId: null,
    kind: 'BURN',
    burnedAmount: '10',
  });
  await row('0.1', 0, {
    createdAt: new Date(cutoff - 1),
    senderUserId: 'private-admin',
    issuedAmount: '0.1',
  });
  await row('0.3', 0, { senderUserId: 'private-admin', issuedAmount: '0.3' });
  const before = JSON.stringify(
    await db.user.findMany({ orderBy: { id: 'asc' } }),
  );
  const beforeCount = await db.transaction.count();
  await app.listen(53454, '127.0.0.1');
  const request = async (query = '') => {
    const response = await fetch('http://127.0.0.1:53454/statistics' + query);
    return { response, body: await response.json() };
  };
  try {
    await t.test(
      'unauthenticated daily snapshot, money precision and midnight boundary',
      async () => {
        const { response, body } = await request();
        assert.equal(response.status, 200);
        assert.equal(
          response.headers.get('cache-control'),
          'public, max-age=300',
        );
        assert.equal(body.asOf, new Date(cutoff).toISOString());
        assert.equal(body.days.length, 30);
        assert.equal(body.ledgerStartDate, tokyoDate(at(99)));
        assert.deepEqual(body.totals, {
          circulatingAmount: '1000',
          accountCount: 3,
          transactionCount: 4,
          transactionAmount: '17.3',
          issuedAmount: '2.1',
          burnedAmount: '15',
        });
        assert.equal(body.days.at(-1).transactionAmount, '0.1');
        assert.equal(body.days.at(-1).circulatingAmount, '1000');
        assert.equal(body.days.at(-2).circulatingAmount, '999.9');
        assert.equal(body.days.at(-4).transactionCount, 0);
        assert.equal(body.days.at(-4).burnedAmount, '10');
        assert.equal(body.days.at(-4).accountCount, 2);
        assert.equal(body.days.at(-3).openedAccountCount, 1);
      },
    );
    await t.test(
      'all history retains old transfers but never invents old issuance',
      async () => {
        const { body } = await request('?period=all');
        assert.equal(body.days.length, 120);
        assert.equal(body.totals.transactionCount, 5);
        assert.equal(body.totals.transactionAmount, '67.3');
        assert.equal(body.days[10].transactionAmount, '50');
        assert.equal(body.days[10].issuedAmount, null);
        assert.equal(body.days[10].circulatingAmount, null);
        assert.equal(body.days[21].issuedAmount, '0');
        assert.equal(body.days[21].circulatingAmount, '1012.9');
      },
    );
    await t.test(
      'strict public field allowlist and no account filtering',
      async () => {
        const { body } = await request('?period=365');
        assert.deepEqual(Object.keys(body).sort(), [
          'accountHistoryStartDate',
          'asOf',
          'days',
          'endDate',
          'ledgerStartDate',
          'startDate',
          'totals',
        ]);
        for (const day of body.days)
          assert.deepEqual(Object.keys(day).sort(), [
            'accountCount',
            'burnedAmount',
            'circulatingAmount',
            'date',
            'issuedAmount',
            'openedAccountCount',
            'transactionAmount',
            'transactionCount',
          ]);
        const text = JSON.stringify(body);
        for (const secret of [
          'private-',
          'PRIVATE-MEMO',
          'DO-NOT-EXPOSE',
          'senderId',
          'recipientId',
          'externalData',
        ])
          assert(!text.includes(secret));
        for (const query of [
          '?period=1',
          '?period=all&accountId=private-alice',
          '?start=2026-01-01',
          '?period=30&period=90',
        ])
          assert.equal((await request(query)).response.status, 400);
      },
    );
    await t.test(
      'unknown ledger and failed cache entries stay safe',
      async () => {
        await db.$executeRaw`UPDATE _prisma_migrations SET finished_at=NULL WHERE migration_name='20261208194942_balance_free_bots'`;
        const result = await new PublicStatisticsService(db).statistics({});
        assert.equal(result.ledgerStartDate, null);
        assert.equal(result.totals.circulatingAmount, null);
        assert.equal(result.totals.issuedAmount, null);
        assert(result.days.every((x) => x.burnedAmount === null));
        let attempts = 0;
        const flaky = new PublicStatisticsService({
          $transaction: async () => {
            attempts++;
            if (attempts === 1) throw new Error('offline');
            return result;
          },
        });
        await assert.rejects(flaky.statistics({}), /offline/);
        const [a, b] = await Promise.all([
          flaky.statistics({}),
          flaky.statistics({}),
        ]);
        assert.equal(a, b);
        assert.equal(attempts, 2);
        await db.$executeRaw`UPDATE _prisma_migrations SET finished_at=${new Date(at(100).getTime() + 1000)} WHERE migration_name='20261208194942_balance_free_bots'`;
      },
    );
    await t.test(
      'latest supply is available before a complete ledger day exists',
      async () => {
        await db.$executeRaw`UPDATE _prisma_migrations SET finished_at=${new Date(at(1).getTime() + 1000)} WHERE migration_name='20261208194942_balance_free_bots'`;
        try {
          const result = await new PublicStatisticsService(db).statistics({});
          assert.equal(result.ledgerStartDate, tokyoDate(new Date(cutoff)));
          assert.equal(result.totals.circulatingAmount, '1000');
          assert.equal(result.totals.issuedAmount, null);
          assert(result.days.every((day) => day.circulatingAmount === null));
        } finally {
          await db.$executeRaw`UPDATE _prisma_migrations SET finished_at=${new Date(at(100).getTime() + 1000)} WHERE migration_name='20261208194942_balance_free_bots'`;
        }
      },
    );
    await t.test(
      'backfilled account dates never create a false historical zero',
      async () => {
        await db.$executeRaw`UPDATE _prisma_migrations SET finished_at=${new Date(at(1).getTime() + 1000)} WHERE migration_name='20261208031000_multiple_accounts'`;
        try {
          const result = await new PublicStatisticsService(db).statistics({});
          assert.equal(result.totals.accountCount, 3);
          assert.equal(result.accountHistoryStartDate, tokyoDate(at(1)));
          assert(
            result.days
              .slice(0, -1)
              .every(
                (day) =>
                  day.accountCount === null && day.openedAccountCount === null,
              ),
          );
          assert.equal(result.days.at(-1).accountCount, 3);
          assert.equal(result.days.at(-1).openedAccountCount, null);
        } finally {
          await db.$executeRaw`UPDATE _prisma_migrations SET finished_at=${at(125)} WHERE migration_name='20261208031000_multiple_accounts'`;
        }
      },
    );
    await t.test(
      'large circulating totals retain all decimal places',
      async () => {
        await db.user.update({
          where: { id: 'private-alice' },
          data: { balance: '9007199254740993.423456789012345678901234567891' },
        });
        try {
          const result = await new PublicStatisticsService(db).statistics({});
          assert.equal(
            result.totals.circulatingAmount,
            '9007199254740993.123456789012345678901234567891',
          );
        } finally {
          await db.user.update({
            where: { id: 'private-alice' },
            data: { balance: '1000.3' },
          });
        }
      },
    );
    await t.test('no ledger writes or account changes', async () => {
      assert.equal(await db.transaction.count(), beforeCount);
      assert.equal(
        JSON.stringify(await db.user.findMany({ orderBy: { id: 'asc' } })),
        before,
      );
    });
    if (process.env.RUN_POSTMAN === '1')
      await t.test('saved public API contract', async () => {
        fs.mkdirSync('.tmp', { recursive: true });
        const output = fs.openSync('.tmp/public-statistics-postman.log', 'w');
        try {
          await new Promise((resolve, reject) => {
            const child = spawn(
              'postman',
              [
                'collection',
                'run',
                'postman/collections/public-statistics',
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
                : reject(new Error(`Postman failed: ${code}`)),
            );
          });
        } finally {
          fs.closeSync(output);
        }
      });
    if (process.env.STATISTICS_PREVIEW === '1') {
      for (let day = 5; day < 96; day++) {
        await row(String(200 + ((day * 137) % 950)), day, {
          senderUserId: 'private-admin',
          issuedAmount: String(200 + ((day * 137) % 950)),
        });
        await row(String(100 + ((day * 79) % 400)), day, {
          recipientUserId: 'private-bot',
          burnedAmount: String(100 + ((day * 79) % 400)),
        });
      }
      await db.user.update({
        where: { id: 'private-alice' },
        data: { balance: '114521.8' },
      });
      await app.close();
      const preview = await NestFactory.create(TestModule, { logger: false });
      await preview.listen(53454, '127.0.0.1');
      console.log(
        'Synthetic public statistics API: http://127.0.0.1:53454/statistics',
      );
      await new Promise(() => {});
    }
  } finally {
    for (const record of originalMigration)
      await db.$executeRaw`UPDATE _prisma_migrations SET finished_at=${record.finished_at} WHERE migration_name=${record.migration_name}`;
    await app.close();
  }
});
