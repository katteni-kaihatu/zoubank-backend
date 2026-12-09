const test = require('node:test');
const assert = require('node:assert/strict');
const { Prisma } = require('@prisma/client');
const { NotFoundException } = require('@nestjs/common');
const {
  ResoniteWalletController,
} = require('../dist/resonite-wallet/resonite-wallet.controller');
const {
  ResoniteWalletService,
} = require('../dist/resonite-wallet/resonite-wallet.service');
const {
  WalletStoreService,
} = require('../dist/resonite-wallet/wallet-store.service');

function createHarness() {
  delete process.env.REDIS_URL;
  process.env.APP_AUDIENCE = 'https://zoubank.resonite.love';
  process.env.SESSION_SECRET = 'test-session-secret-0123456789';
  delete process.env.RESONITE_WALLET_TOKEN_TTL_SECONDS;

  const mainAccount = {
    id: 'acc_main',
    resoniteUserId: 'U-alice',
    accountName: 'テスト口座',
    branchName: '本店',
    accountNumber: '1234567',
    balance: new Prisma.Decimal('1500'),
    ownerId: null,
    role: 'USER',
  };
  const subAccount = {
    id: 'acc_sub',
    resoniteUserId: null,
    accountName: '貯金口座',
    branchName: '本店',
    accountNumber: '7654321',
    balance: new Prisma.Decimal('500'),
    ownerId: 'acc_main',
    role: 'USER',
  };
  const otherAccount = {
    id: 'acc_mallory',
    resoniteUserId: 'U-mallory',
    accountName: '別人口座',
    branchName: '本店',
    accountNumber: '9999999',
    balance: new Prisma.Decimal('10'),
    ownerId: null,
    role: 'USER',
  };

  const sentOtps = [];
  let botConfigured = true;
  let botSendError = null;
  const bot = {
    isConfigured: () => botConfigured,
    getBotUserId: () => 'U-zoubank',
    sendOtpMessage: async (targetUserId, code, lang) => {
      if (botSendError) throw botSendError;
      sentOtps.push({ targetUserId, code, lang });
    },
  };

  let ownedAccountOverride = null;
  let resolveAccountOverride = null;
  const createdUsers = [];
  const userService = {
    ownerFor: async (id) => (id === 'acc_mallory' ? 'acc_mallory' : 'acc_main'),
    listAccounts: async () => [mainAccount, subAccount],
    getUserById: async (id) => {
      if (id === 'acc_main') return mainAccount;
      if (id === 'acc_mallory') return otherAccount;
      return null;
    },
    getOwnedAccount: async (_actor, id) => {
      if (ownedAccountOverride) {
        const res = ownedAccountOverride;
        ownedAccountOverride = null;
        return res;
      }
      if (id === 'acc_main') return mainAccount;
      if (id === 'acc_sub') return subAccount;
      throw new NotFoundException('Account not found');
    },
    upsertUserByResoniteUserId: async () => mainAccount,
    resolveAccount: async (query) => {
      if (resolveAccountOverride) {
        const fn = resolveAccountOverride;
        resolveAccountOverride = null;
        return fn(query);
      }
      return { id: 'acc_receiver' };
    },
    createUser: async (data) => {
      createdUsers.push(data);
      return { id: 'acc_new_receiver' };
    },
  };

  const txCalls = [];
  const transactionService = {
    createTransaction: async (...args) => {
      txCalls.push(args);
      return { id: 99 };
    },
  };

  const existingRemoteUsers = new Set(['U-alice', 'U-bob', 'U-charlie']);
  const proxyService = {
    getUserInfoById: async (id) =>
      existingRemoteUsers.has(id) ? { id, username: id.slice(2) } : null,
  };

  const prisma = {
    transaction: {
      count: async () => 1,
      findMany: async () => [
        {
          id: 99,
          amount: new Prisma.Decimal('250'),
          createdAt: new Date('2026-12-09T15:30:00.000Z'),
          senderUserId: 'acc_main',
          recipientUserId: 'acc_receiver',
          externalData: { memo: 'テスト送金' },
          sender: {
            id: 'acc_main',
            accountName: 'テスト口座',
            displayName: 'tester',
            branchName: '本店',
            accountNumber: '1234567',
            resoniteUserId: 'U-alice',
          },
          recipient: {
            id: 'acc_receiver',
            accountName: '相手口座',
            displayName: 'bob',
            branchName: '本店',
            accountNumber: '2222222',
            resoniteUserId: 'U-bob',
          },
        },
      ],
    },
  };

  const store = new WalletStoreService();
  const service = new ResoniteWalletService(
    store,
    bot,
    userService,
    transactionService,
    prisma,
    proxyService,
  );

  return {
    service,
    store,
    sentOtps,
    txCalls,
    createdUsers,
    mainAccount,
    setBotConfigured: (v) => {
      botConfigured = v;
    },
    setBotSendError: (err) => {
      botSendError = err;
    },
    setOwnedAccountOverride: (acc) => {
      ownedAccountOverride = acc;
    },
    setResolveAccountOverride: (fn) => {
      resolveAccountOverride = fn;
    },
  };
}

test('same-origin web confirmation flow: start -> info -> approve with 4-digit code -> single-use poll -> 3h token', async () => {
  const h = createHarness();
  const started = await h.service.startBrowserAuth({
    resoniteUserId: 'U-alice',
  });
  assert.ok(started.loginId);
  assert.ok(started.pollSecret);
  assert.match(started.confirmCode, /^\d{4}$/);
  assert.equal(
    started.authUrl,
    `https://zoubank.resonite.love/wallet-confirm?loginId=${encodeURIComponent(started.loginId)}`,
  );

  const info = await h.service.getBrowserAuthInfo('acc_main', started.loginId);
  assert.equal(info.matchesCurrentUser, true);
  assert.equal(info.tokenTtlSeconds, 10800);

  // Wrong pollSecret rejected
  await assert.rejects(
    () =>
      h.service.pollBrowserAuth({
        loginId: started.loginId,
        pollSecret: 'wrong-secret',
      }),
    { status: 401 },
  );

  // Wrong user cannot approve
  await assert.rejects(
    () =>
      h.service.approveBrowserAuth('acc_mallory', {
        loginId: started.loginId,
        confirmCode: started.confirmCode,
      }),
    { status: 403 },
  );

  // Wrong confirmCode rejected
  const wrongCode = started.confirmCode === '0000' ? '1111' : '0000';
  await assert.rejects(
    () =>
      h.service.approveBrowserAuth('acc_main', {
        loginId: started.loginId,
        confirmCode: wrongCode,
      }),
    { status: 400 },
  );

  // Correct user + confirmCode approves
  assert.deepEqual(
    await h.service.approveBrowserAuth('acc_main', {
      loginId: started.loginId,
      confirmCode: started.confirmCode,
    }),
    { ok: true },
  );

  // Poll returns 3-hour token once
  const done = await h.service.pollBrowserAuth({
    loginId: started.loginId,
    pollSecret: started.pollSecret,
  });
  assert.equal(done.status, 'authenticated');
  assert.match(done.token, /^zbw_/);
  assert.equal(done.expiresIn, 10800);
  assert.equal(done.account.id, 'acc_main');
  assert.equal(done.accounts.length, 2);

  // Second poll returns expired (single-use)
  assert.deepEqual(
    await h.service.pollBrowserAuth({
      loginId: started.loginId,
      pollSecret: started.pollSecret,
    }),
    { status: 'expired' },
  );
});

test('web confirmation locks out after 5 wrong confirmCode attempts', async () => {
  const h = createHarness();
  const started = await h.service.startBrowserAuth({
    resoniteUserId: 'U-alice',
  });
  const wrongCode = started.confirmCode === '0000' ? '1111' : '0000';
  for (let i = 0; i < 5; i++) {
    await assert.rejects(
      () =>
        h.service.approveBrowserAuth('acc_main', {
          loginId: started.loginId,
          confirmCode: wrongCode,
        }),
      { status: 400 },
    );
  }
  await assert.rejects(
    () =>
      h.service.approveBrowserAuth('acc_main', {
        loginId: started.loginId,
        confirmCode: started.confirmCode,
      }),
    { status: 404 },
  );
});

test('bot OTP flow: verifies remote user, enforces cooldown even on error, atomic 5-try lockout, single-use', async () => {
  const h = createHarness();

  // Nonexistent Resonite user rejected before calling bot
  await assert.rejects(
    () => h.service.requestOtp({ resoniteUserId: 'U-does-not-exist' }),
    { status: 404 },
  );
  assert.equal(h.sentOtps.length, 0);

  // Bot send failure keeps cooldown active (prevents login/DM storms)
  h.setBotSendError(new Error('hub down'));
  await assert.rejects(
    () => h.service.requestOtp({ resoniteUserId: 'U-charlie' }),
    /hub down/,
  );
  h.setBotSendError(null);
  await assert.rejects(
    () => h.service.requestOtp({ resoniteUserId: 'U-charlie' }),
    { status: 429 },
  );

  // Normal flow
  const req = await h.service.requestOtp({
    resoniteUserId: 'U-alice',
    lang: 'ja',
  });
  assert.equal(req.botUserId, 'U-zoubank');
  assert.equal(h.sentOtps.length, 1);
  const code = h.sentOtps[0].code;
  assert.match(code, /^\d{6}$/);

  // Cooldown
  await assert.rejects(
    () => h.service.requestOtp({ resoniteUserId: 'U-alice' }),
    { status: 429 },
  );

  // Wrong code
  const wrong = code === '000000' ? '111111' : '000000';
  await assert.rejects(
    () =>
      h.service.verifyOtp({
        challengeId: req.challengeId,
        resoniteUserId: 'U-alice',
        otp: wrong,
      }),
    { status: 401 },
  );

  // Valid code -> 3h token
  const res = await h.service.verifyOtp({
    challengeId: req.challengeId,
    resoniteUserId: 'U-alice',
    otp: code,
  });
  assert.match(res.token, /^zbw_/);
  assert.equal(res.expiresIn, 10800);

  // Replay rejected
  await assert.rejects(
    () =>
      h.service.verifyOtp({
        challengeId: req.challengeId,
        resoniteUserId: 'U-alice',
        otp: code,
      }),
    { status: 401 },
  );

  // 5 wrong attempts lock out challenge atomically
  const req2 = await h.service.requestOtp({ resoniteUserId: 'U-bob' });
  const code2 = h.sentOtps[1].code;
  const wrong2 = code2 === '000000' ? '111111' : '000000';
  for (let i = 0; i < 5; i++) {
    await assert.rejects(
      () =>
        h.service.verifyOtp({
          challengeId: req2.challengeId,
          resoniteUserId: 'U-bob',
          otp: wrong2,
        }),
      { status: 401 },
    );
  }
  await assert.rejects(
    () =>
      h.service.verifyOtp({
        challengeId: req2.challengeId,
        resoniteUserId: 'U-bob',
        otp: code2,
      }),
    { status: 401 },
  );

  // Disabled bot -> 503
  h.setBotConfigured(false);
  await assert.rejects(
    () => h.service.requestOtp({ resoniteUserId: 'U-alice' }),
    { status: 503 },
  );
});

test('authenticated ops: summary, flat transactions, idempotent transfer, BOT block, logout', async () => {
  const h = createHarness();
  const req = await h.service.requestOtp({ resoniteUserId: 'U-alice' });
  const { token } = await h.service.verifyOtp({
    challengeId: req.challengeId,
    resoniteUserId: 'U-alice',
    otp: h.sentOtps[0].code,
  });

  const summary = await h.service.getSummary({ token });
  assert.equal(summary.account.balance, '1500');
  assert.equal(summary.accounts.length, 2);

  const txs = await h.service.getTransactions({ token, page: 1, limit: 5 });
  assert.equal(txs.total, 1);
  assert.deepEqual(txs.items[0], {
    id: 99,
    isSender: true,
    amount: '250',
    counterpart: '相手口座',
    counterpartAddress: '本店 / 2222222',
    memo: 'テスト送金',
    date: '2026/12/10 00:30',
  });

  // Idempotent transfer: second call with same idempotencyKey returns cached result without calling createTransaction again
  const tx1 = await h.service.transfer({
    token,
    recipient: 'U-bob',
    amount: '250',
    memo: 'テスト送金',
    idempotencyKey: 'tx-idem-0001',
  });
  const tx2 = await h.service.transfer({
    token,
    recipient: 'U-bob',
    amount: '250',
    memo: 'テスト送金',
    idempotencyKey: 'tx-idem-0001',
  });
  assert.deepEqual(tx1, tx2);
  assert.equal(h.txCalls.length, 1);

  // Auto-create missing U-... recipient
  h.setResolveAccountOverride(() => {
    throw new NotFoundException('not found');
  });
  await h.service.transfer({
    token,
    recipient: 'U-brandnew',
    amount: '10',
  });
  assert.deepEqual(h.createdUsers, [{ resoniteUserId: 'U-brandnew' }]);

  // Block BOT/ADMIN account as sender
  h.setOwnedAccountOverride({ ...h.mainAccount, role: 'BOT' });
  await assert.rejects(
    () => h.service.transfer({ token, recipient: 'U-bob', amount: '10' }),
    { status: 403 },
  );

  // Block self-transfer & negative amount
  h.setResolveAccountOverride(() => ({ id: 'acc_main' }));
  await assert.rejects(
    () => h.service.transfer({ token, recipient: 'U-alice', amount: '10' }),
    { status: 400 },
  );
  await assert.rejects(
    () => h.service.transfer({ token, recipient: 'U-bob', amount: '-5' }),
    { status: 400 },
  );

  // Logout immediately invalidates token
  await h.service.logout({ token });
  await assert.rejects(() => h.service.getSummary({ token }), { status: 401 });
});

test('WalletStoreService fails closed with 503 when REDIS_URL is configured but Redis is unavailable', async () => {
  process.env.REDIS_URL = 'redis://127.0.0.1:1';
  const store = new WalletStoreService();
  store.onModuleInit();
  await assert.rejects(() => store.getJson('zoubank:rwallet:token:abc'), {
    status: 503,
  });
  await store.onModuleDestroy();
  delete process.env.REDIS_URL;
});

test('ResoniteWalletController blocks CSRF on auth/approve (requires JSON + same-origin)', async () => {
  const h = createHarness();
  const ctrl = new ResoniteWalletController(h.service);
  const started = await h.service.startBrowserAuth({
    resoniteUserId: 'U-alice',
  });
  const body = { loginId: started.loginId, confirmCode: started.confirmCode };
  const session = { user: { id: 'acc_main' } };

  // Form-urlencoded blocked
  assert.throws(
    () =>
      ctrl.approveBrowserAuth(
        session,
        'https://zoubank.resonite.love',
        'same-origin',
        'application/x-www-form-urlencoded',
        body,
      ),
    { status: 400 },
  );

  // Cross-origin JSON blocked
  assert.throws(
    () =>
      ctrl.approveBrowserAuth(
        session,
        'https://evil.resonite.love',
        'same-site',
        'application/json',
        body,
      ),
    { status: 403 },
  );

  // Same-origin JSON succeeds
  assert.deepEqual(
    await ctrl.approveBrowserAuth(
      session,
      'https://zoubank.resonite.love',
      'same-origin',
      'application/json',
      body,
    ),
    { ok: true },
  );
});
