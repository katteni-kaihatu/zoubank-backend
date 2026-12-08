require('reflect-metadata');
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { randomUUID, randomBytes, createHash } = require('node:crypto');
const { generateKeyPair, exportSPKI, SignJWT } = require('jose');
const { NestFactory } = require('@nestjs/core');
const session = require('express-session');

test('account API keys and bank administration enforce ownership and issuance approval', async t => {
  assert.match(process.env.DATABASE_URL ?? '', /\/bank_access_test(?:\?|$)/, 'Only the isolated bank_access_test database is allowed');
  delete process.env.ADMIN_API_TOKEN;
  delete process.env.BANK_ADMIN_ACCOUNT_IDS;
  process.env.APP_AUDIENCE = 'http://127.0.0.1:3404';
  process.env.BANK_PUBLIC_ORIGIN = process.env.APP_AUDIENCE;
  process.env.AUTH_PUBLIC_KEY_URL = 'http://127.0.0.1:53437/publickey';
  const identities = { owner: randomUUID(), other: randomUUID(), admin: randomUUID() };
  process.env.BANK_ADMIN_AUTH_IDS = identities.admin;
  const { PrismaService } = require('../dist/prisma/prisma.service');
  const { ApiKeyService } = require('../dist/user/api-key.service');
  const { BankAdminService } = require('../dist/admin/bank-admin.service');
  const { TransactionService } = require('../dist/transaction/transaction.service');
  const { UserService } = require('../dist/user/user.service');
  const { AppModule } = require('../dist/app.module');
  const db = new PrismaService();
  await db.bankAdminAction.deleteMany(); await db.botRoleRequest.deleteMany(); await db.accountApiKey.deleteMany();
  await db.gamePayment.deleteMany(); await db.gameApplication.deleteMany(); await db.transaction.deleteMany(); await db.userAlias.deleteMany();
  await db.user.deleteMany({ where: { ownerId: { not: null } } }); await db.user.deleteMany();
  const pair = await generateKeyPair('EdDSA');
  const key = await exportSPKI(pair.publicKey);
  const tokens = Object.fromEntries(await Promise.all(Object.entries(identities).map(async ([name, id]) => [name, await new SignJWT({ id, displayName: name, resoniteUserId: null }).setProtectedHeader({ alg: 'EdDSA' }).setAudience(process.env.APP_AUDIENCE).setExpirationTime('1h').sign(pair.privateKey)])));
  const fixture = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/publickey') return res.end(JSON.stringify({ key }));
    const name = req.url?.replace('/token/', '');
    if (tokens[name]) return res.end(JSON.stringify({ token: tokens[name] }));
    res.statusCode = 404; res.end('{}');
  });
  await new Promise(resolve => fixture.listen(53437, '127.0.0.1', resolve));
  const app = await NestFactory.create(AppModule, { logger: false });
  app.use(session({ name: 'zoubank-session', secret: randomBytes(32).toString('hex'), resave: false, saveUninitialized: false }));
  await app.listen(3404, '127.0.0.1');
  const base = process.env.APP_AUDIENCE;
  async function request(path, { method = 'GET', cookie, token, body, origin = base } = {}) {
    const response = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', Origin: origin, ...(cookie ? { Cookie: cookie } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json(), cookie: response.headers.get('set-cookie')?.split(';')[0] };
  }
  async function login(name) { const result = await request('/auth', { method: 'POST', token: tokens[name] }); assert.equal(result.status, 201); return result; }
  let owner, other, admin, readKey, writeKey, child;
  try {
    owner = await login('owner'); other = await login('other'); admin = await login('admin');
    child = (await request('/accounts', { method: 'POST', cookie: owner.cookie, body: { accountName: 'API用口座', branchName: 'テスト' } })).body;
    await t.test('administration is server-authorized and API-key management requires owner session and Origin', async () => {
      assert.equal((await request('/admin/me', { cookie: owner.cookie })).body.isAdmin, false);
      assert.equal((await request('/admin/me', { cookie: admin.cookie })).body.isAdmin, true);
      assert.equal((await request('/admin/accounts')).status, 401);
      assert.equal((await request('/admin/accounts', { cookie: owner.cookie })).status, 403);
      assert.equal((await request(`/accounts/${owner.body.id}/api-keys`, { cookie: other.cookie })).status, 404);
      const body = { name: 'read', scopes: ['account:read'] };
      assert.equal((await request(`/accounts/${owner.body.id}/api-keys`, { method: 'POST', cookie: owner.cookie, body, origin: 'https://other.example' })).status, 403);
      assert.equal((await request(`/accounts/${owner.body.id}/api-keys`, { method: 'POST', cookie: owner.cookie, body: { ...body, role: 'BOT' } })).status, 400);
      assert.equal((await request(`/accounts/${owner.body.id}/api-keys`, { method: 'POST', cookie: owner.cookie, body: { ...body, scopes: ['admin'] } })).status, 400);
      assert.equal((await request(`/accounts/${owner.body.id}/api-keys`, { method: 'POST', cookie: owner.cookie, body: { ...body, expiresAt: '2000-01-01T00:00:00Z' } })).status, 400);
    });
    await t.test('keys are shown once, hashed at rest and limited to one account and explicit scopes', async () => {
      const created = await request(`/accounts/${owner.body.id}/api-keys`, { method: 'POST', cookie: owner.cookie, body: { name: '参照用', scopes: ['account:read'] } });
      assert.equal(created.status, 201); readKey = created.body;
      assert.match(readKey.secret, /^zbk_[A-Za-z0-9_-]{43}$/);
      const stored = await db.accountApiKey.findUniqueOrThrow({ where: { id: readKey.id } });
      assert.equal(stored.tokenHash, createHash('sha256').update(readKey.secret).digest('hex'));
      assert.ok(!JSON.stringify(stored).includes(readKey.secret));
      const list = await request(`/accounts/${owner.body.id}/api-keys`, { cookie: owner.cookie });
      assert.ok(!JSON.stringify(list.body).includes('secret'));
      assert.ok(!JSON.stringify(list.body).includes('tokenHash'));
      assert.equal((await request(`/accounts/${owner.body.id}/api-keys`, { token: readKey.secret })).status, 401);
      assert.equal((await request('/admin/accounts', { token: readKey.secret })).status, 401);
      const accounts = await request('/accounts', { token: readKey.secret });
      assert.equal(accounts.status, 200); assert.deepEqual(accounts.body.map(a => a.id), [owner.body.id]);
      assert.equal((await request(`/accounts/${child.id}`, { token: readKey.secret })).status, 404);
      assert.equal((await request('/transaction', { method: 'POST', token: readKey.secret, body: { recipientId: other.body.id, amount: '1' } })).status, 403);
      assert.ok((await db.accountApiKey.findUniqueOrThrow({ where: { id: readKey.id } })).lastUsedAt);
    });
    await t.test('administrator funds are recorded and identical grant retries issue only once', async () => {
      const input = { requestId: randomUUID(), amount: '30.5', note: 'Bot用の原資' };
      assert.equal((await request(`/admin/accounts/${owner.body.id}/fund`, { method: 'POST', cookie: owner.cookie, body: input })).status, 403);
      assert.equal((await request(`/admin/accounts/${owner.body.id}/fund`, { method: 'POST', cookie: admin.cookie, origin: 'https://other.example', body: input })).status, 403);
      const funded = await request(`/admin/accounts/${owner.body.id}/fund`, { method: 'POST', cookie: admin.cookie, body: input });
      assert.equal(funded.status, 201); assert.ok(Number.isInteger(funded.body.transactionId));
      assert.deepEqual((await request(`/admin/accounts/${owner.body.id}/fund`, { method: 'POST', cookie: admin.cookie, body: input })).body, funded.body);
      assert.equal((await request(`/admin/accounts/${owner.body.id}/fund`, { method: 'POST', cookie: admin.cookie, body: { ...input, amount: '31' } })).status, 409);
      assert.equal((await db.user.findUniqueOrThrow({ where: { id: owner.body.id } })).balance.toString(), '30.5');
      assert.equal((await db.transaction.findUniqueOrThrow({ where: { id: funded.body.transactionId } })).recipientUserId, owner.body.id);
    });
    await t.test('transfer keys cannot debit another owned wallet and retain the ordinary balance limit', async () => {
      writeKey = (await request(`/accounts/${owner.body.id}/api-keys`, { method: 'POST', cookie: owner.cookie, body: { name: '送金用', scopes: ['transfer:write'] } })).body;
      assert.equal((await request('/accounts', { token: writeKey.secret })).status, 403);
      assert.equal((await request('/transaction', { method: 'POST', token: writeKey.secret, body: { senderId: child.id, recipientId: other.body.id, amount: '1' } })).status, 403);
      const moved = await request('/transaction', { method: 'POST', token: writeKey.secret, body: { recipientId: other.body.id, amount: '5.25' } });
      assert.equal(moved.status, 201); assert.equal(moved.body.message, 'Transaction completed');
      assert.equal((await db.user.findUniqueOrThrow({ where: { id: owner.body.id } })).balance.toString(), '25.25');
      assert.equal((await request('/transaction', { method: 'POST', token: writeKey.secret, body: { recipientId: other.body.id, amount: '1000' } })).status, 400);
    });
    await t.test('expired and revoked keys are rejected, including revocation after preliminary authentication', async () => {
      await db.accountApiKey.update({ where: { id: readKey.id }, data: { expiresAt: new Date(0) } });
      assert.equal((await request('/accounts', { token: readKey.secret })).status, 401);
      const keys = app.get(ApiKeyService);
      await keys.authenticate(`Bearer ${writeKey.secret}`, 'transfer:write');
      assert.equal((await request(`/accounts/${owner.body.id}/api-keys/${writeKey.id}`, { method: 'DELETE', cookie: owner.cookie })).status, 200);
      assert.equal((await request(`/accounts/${owner.body.id}/api-keys/${writeKey.id}`, { method: 'DELETE', cookie: owner.cookie })).status, 200);
      assert.equal((await request('/transaction', { method: 'POST', token: writeKey.secret, body: { recipientId: other.body.id, amount: '1' } })).status, 401);
      await assert.rejects(app.get(TransactionService).createTransaction({ id: owner.body.id, role: 'USER' }, { id: other.body.id, role: 'USER' }, new (require('@prisma/client').Prisma.Decimal)('1'), {}, { id: owner.body.id, role: 'USER', allowOwnedAccounts: false, apiKeyId: writeKey.id }), { status: 401 });
    });
    await t.test('only administrator approval changes USER to BOT; demotion immediately restores balance checks', async () => {
      const path = `/accounts/${owner.body.id}/bot-requests`;
      const requested = await request(path, { method: 'POST', cookie: owner.cookie, body: { reason: 'コミュニティへの報酬用' } });
      assert.equal(requested.status, 201);
      const pendingList = await request('/admin/bot-requests', { cookie: admin.cookie });
      assert.equal(pendingList.body.find(item => item.id === requested.body.id).requester.id, owner.body.id);
      assert.equal((await db.user.findUniqueOrThrow({ where: { id: owner.body.id } })).role, 'USER');
      assert.equal((await request(path, { method: 'POST', cookie: owner.cookie, body: { reason: 'duplicate' } })).status, 409);
      assert.equal((await request(`/accounts/${owner.body.id}`, { method: 'PATCH', cookie: owner.cookie, body: { role: 'BOT' } })).status, 400);
      assert.equal((await request(`/admin/bot-requests/${requested.body.id}/approve`, { method: 'POST', cookie: owner.cookie, body: {} })).status, 403);
      assert.equal((await request(`/admin/bot-requests/${requested.body.id}/approve`, { method: 'POST', cookie: admin.cookie, body: { note: '承認' } })).status, 201);
      assert.equal((await request(`/admin/bot-requests/${requested.body.id}/approve`, { method: 'POST', cookie: admin.cookie, body: { note: '承認' } })).status, 201);
      const key = (await request(`/accounts/${owner.body.id}/api-keys`, { method: 'POST', cookie: owner.cookie, body: { name: 'Bot', scopes: ['transfer:write'] } })).body;
      assert.equal((await request('/transaction', { method: 'POST', token: key.secret, body: { recipientId: other.body.id, amount: '1000' } })).status, 201);
      assert.equal((await db.user.findUniqueOrThrow({ where: { id: owner.body.id } })).balance.toString(), '0');
      const burns = await db.transaction.findMany({ where: { senderUserId: owner.body.id, kind: 'BURN' } });
      assert.equal(burns.length, 1);
      assert.equal(burns[0].burnedAmount.toString(), '25.25');
      const paidToBot = await request('/transaction', { method: 'POST', cookie: other.cookie, body: { recipientId: owner.body.id, amount: '1.25' } });
      assert.equal(paidToBot.status, 201);
      const received = await request(`/accounts/${owner.body.id}`, { cookie: owner.cookie });
      assert.equal(received.body.balance, '0');
      assert.equal(received.body.incomingTransfers.find(entry => entry.id === paidToBot.body.transactionId).burnedAmount, '1.25');
      const paidFromUser = await request(`/accounts/${other.body.id}`, { cookie: other.cookie });
      assert.ok(paidFromUser.body.outgoingTransfers.some(entry => entry.id === paidToBot.body.transactionId));
      assert.equal((await request(`/admin/accounts/${owner.body.id}/fund`, { method: 'POST', cookie: admin.cookie, body: { requestId: randomUUID(), amount: '10', note: 'test' } })).status, 409);
      assert.equal((await request(`/admin/accounts/${owner.body.id}/demote`, { method: 'POST', cookie: admin.cookie, body: {} })).status, 201);
      assert.equal((await request('/transaction', { method: 'POST', token: key.secret, body: { recipientId: other.body.id, amount: '1000' } })).status, 400);
      const next = await request(path, { method: 'POST', cookie: owner.cookie, body: { reason: '再申請' } });
      assert.equal((await request(`/admin/bot-requests/${next.body.id}/reject`, { method: 'POST', cookie: admin.cookie, body: { note: '今回は見送り' } })).status, 201);
      assert.equal((await request(path, { cookie: owner.cookie })).body[0].reviewNote, '今回は見送り');
      assert.equal((await db.user.findUniqueOrThrow({ where: { id: owner.body.id } })).role, 'USER');
    });
    await t.test('concurrent grant retries and duplicate BOT applications are serialized', async () => {
      const service = app.get(BankAdminService);
      const input = { requestId: randomUUID(), amount: '10', note: '並行確認' };
      const grants = await Promise.all([service.fund(admin.body.id, child.id, input), service.fund(admin.body.id, child.id, input)]);
      assert.equal(grants[0].transactionId, grants[1].transactionId);
      assert.equal((await db.user.findUniqueOrThrow({ where: { id: child.id } })).balance.toString(), '10');
      const requests = await Promise.allSettled([service.requestRole(owner.body.id, child.id, { reason: 'first' }), service.requestRole(owner.body.id, child.id, { reason: 'second' })]);
      assert.equal(requests.filter(result => result.status === 'fulfilled').length, 1);
      assert.equal(requests.find(result => result.status === 'rejected').reason.status, 409);
    });
    await t.test('active key limits survive concurrent creation and a revoked key releases one slot', async () => {
      const keys = app.get(ApiKeyService);
      const results = await Promise.allSettled(Array.from({ length: 21 }, (_, index) => keys.create(owner.body.id, child.id, { name: `key ${index}`, scopes: ['account:read'] })));
      const created = results.filter(result => result.status === 'fulfilled').map(result => result.value);
      assert.equal(created.length, 20);
      assert.equal(results.find(result => result.status === 'rejected').reason.status, 409);
      await keys.revoke(owner.body.id, child.id, created[0].id);
      assert.ok((await keys.create(owner.body.id, child.id, { name: 'replacement', scopes: ['account:read'] })).secret);
    });
    await t.test('legacy user API tokens still work and admin output contains no key material', async () => {
      await app.get(BankAdminService).fund(admin.body.id, owner.body.id, { requestId: randomUUID(), amount: '1', note: 'legacy API compatibility' });
      const token = randomBytes(32).toString('hex');
      await db.user.update({ where: { id: owner.body.id }, data: { APITokenHash: createHash('sha256').update(token).digest('hex') } });
      assert.equal((await request('/transaction', { method: 'POST', token, body: { recipientId: other.body.id, amount: '1' } })).status, 201);
      const accounts = await request('/admin/accounts', { cookie: admin.cookie });
      const actions = await request('/admin/actions', { cookie: admin.cookie });
      assert.equal(accounts.status, 200); assert.equal(actions.status, 200);
      assert.ok(!JSON.stringify([accounts.body, actions.body]).includes('tokenHash'));
      assert.ok(!JSON.stringify([accounts.body, actions.body]).includes('APITokenHash'));
      assert.ok(!JSON.stringify([accounts.body, actions.body]).includes(readKey.secret));
    });
    await t.test('admin account details authorize every read and paginate only the selected ledger', async () => {
      const wallet = await db.user.create({ data: { ownerId: owner.body.id, accountName: '履歴確認', branchName: '履歴', accountNumber: '1000001' } });
      const empty = await db.user.create({ data: { ownerId: owner.body.id, accountName: '空の口座', branchName: '履歴', accountNumber: '1000002' } });
      const path = `/admin/accounts/${wallet.id}`;
      assert.equal((await request(path)).status, 401);
      assert.equal((await request(path, { token: readKey.secret })).status, 401);
      assert.equal((await request(path, { cookie: owner.cookie })).status, 403);
      assert.equal((await request('/admin/accounts/missing', { cookie: owner.cookie })).status, 403);
      assert.equal((await request('/admin/accounts/missing', { cookie: admin.cookie })).status, 404);
      for (const suffix of ['?limit=0', '?limit=101', '?limit=2.5', '?limit=1&limit=2', '?cursor=-1', '?cursor=2147483648', '?direction=other', '?direction=all&direction=incoming']) {
        assert.equal((await request(path + suffix, { cookie: admin.cookie })).status, 400, suffix);
      }
      const records = [];
      for (let i = 0; i < 5; i++) records.push(await db.transaction.create({ data: {
        senderUserId: i % 2 ? wallet.id : other.body.id,
        recipientUserId: i === 3 ? null : i % 2 ? other.body.id : wallet.id,
        amount: '1.125', kind: i === 3 ? 'BURN' : i === 1 ? 'REFUND' : 'TRANSFER',
        burnedAmount: i === 3 ? '1.125' : '0', externalData: { memo: `history-${i}` },
      } }));
      const unrelated = await db.transaction.create({ data: { senderUserId: other.body.id, recipientUserId: admin.body.id, amount: 1, externalData: {} } });
      const first = await request(path + '?limit=2', { cookie: admin.cookie });
      assert.equal(first.status, 200);
      assert.equal(first.body.account.id, wallet.id);
      assert.deepEqual(first.body.transactions.map(x => x.id), [records[4].id, records[3].id]);
      assert.equal(first.body.transactions[1].recipient, null);
      assert.equal(first.body.transactions[0].amount, '1.125');
      assert.equal(first.body.nextCursor, records[3].id);
      assert.ok(!JSON.stringify(first.body).includes('APITokenHash'));
      assert.ok(!JSON.stringify(first.body).includes('tokenHash'));
      assert.ok(!('balance' in first.body.transactions[0].sender));
      await db.transaction.create({ data: { senderUserId: wallet.id, recipientUserId: other.body.id, amount: 2, externalData: {} } });
      const second = await request(path + `?limit=2&cursor=${first.body.nextCursor}`, { cookie: admin.cookie });
      assert.deepEqual(second.body.transactions.map(x => x.id), [records[2].id, records[1].id]);
      const last = await request(path + `?limit=2&cursor=${second.body.nextCursor}`, { cookie: admin.cookie });
      assert.deepEqual(last.body.transactions.map(x => x.id), [records[0].id]);
      assert.equal(last.body.nextCursor, null);
      const incoming = await request(path + '?direction=incoming', { cookie: admin.cookie });
      assert.deepEqual(incoming.body.transactions.map(x => x.id), [records[4].id, records[2].id, records[0].id]);
      const outgoing = await request(path + '?direction=outgoing', { cookie: admin.cookie });
      assert.ok(outgoing.body.transactions.every(x => x.senderUserId === wallet.id));
      assert.ok(outgoing.body.transactions.some(x => x.kind === 'REFUND'));
      assert.ok(outgoing.body.transactions.some(x => x.kind === 'BURN'));
      assert.ok(!outgoing.body.transactions.some(x => x.id === unrelated.id));
      const noHistory = await request(`/admin/accounts/${empty.id}`, { cookie: admin.cookie });
      assert.deepEqual(noHistory.body.transactions, []);
      assert.equal(noHistory.body.nextCursor, null);
      const adminChild = await db.user.create({ data: { ownerId: admin.body.id, accountName: '管理者の子口座', branchName: '履歴', accountNumber: '1000003' } });
      await app.get(BankAdminService).account(adminChild.id, wallet.id, {});
    });
    if (process.env.RUN_POSTMAN === '1') await t.test('saved Postman account-access requests pass against the real local API', async () => {
      const output = fs.openSync('.tmp/account-access-postman.txt', 'w');
      try {
        await new Promise((resolve, reject) => {
          const process = spawn('postman', ['collection', 'run', 'postman/collections/account-access', '--no-report-events'], { shell: true, windowsHide: true, stdio: ['ignore', output, output] });
          process.on('error', reject); process.on('exit', code => code === 0 ? resolve() : reject(new Error(`Postman failed with ${code}; inspect .tmp/account-access-postman.txt`)));
        });
      } finally { fs.closeSync(output); }
    });
  } finally {
    await app.close(); await new Promise(resolve => fixture.close(resolve)); await db.$disconnect();
  }
});
