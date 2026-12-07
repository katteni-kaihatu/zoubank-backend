const test = require('node:test');
const assert = require('node:assert/strict');
const {Prisma} = require('@prisma/client');
const {PrismaService} = require('../dist/prisma/prisma.service');
const {UserService} = require('../dist/user/user.service');
const {AuthController} = require('../dist/auth/auth.controller');

test('Auth account ownership with PostgreSQL', async t => {
    assert.match(process.env.DATABASE_URL ?? '', /\/bank_test(?:\?|$)/, 'Use only the isolated bank_test database');
    const prisma = new PrismaService();
    await prisma.transaction.deleteMany();
    await prisma.user.deleteMany();
    const users = new UserService(prisma);
    try {
        await t.test('preserves an existing wallet, balance and transaction references', async () => {
            const legacy = await prisma.user.create({data: {resoniteUserId: 'U-existing', balance: new Prisma.Decimal('1234.50'), branchName: '支店', accountNumber: '1234567'}});
            const transfer = await prisma.transaction.create({data: {recipientUserId: legacy.id, amount: new Prisma.Decimal('50'), externalData: {memo: 'existing'}}});
            const bound = await users.upsertUserByAuthIdentity('auth-existing', 'U-existing', 'Existing User');
            assert.equal(bound.id, legacy.id);
            assert.equal(bound.balance.toString(), '1234.5');
            assert.equal(bound.accountNumber, '1234567');
            assert.equal((await prisma.transaction.findUniqueOrThrow({where: {id: transfer.id}})).recipientUserId, legacy.id);
            assert.equal((await users.upsertUserByAuthIdentity('auth-existing', 'U-existing', null)).id, legacy.id);
            assert.equal(await prisma.user.count({where: {resoniteUserId: 'U-existing'}}), 1);
        });
        await t.test('creates and reopens a wallet without Resonite', async () => {
            const created = await users.upsertUserByAuthIdentity('auth-grid', null, 'Grid User');
            assert.equal(created.resoniteUserId, null);
            assert.equal(created.balance.toString(), '0');
            assert.equal(created.displayName, 'Grid User');
            assert.equal((await users.upsertUserByAuthIdentity('auth-grid', null, null)).id, created.id);
            assert.equal((await users.getUserByAuthId('auth-grid')).id, created.id);
        });
        await t.test('rejects ownership collisions without moving funds', async () => {
            const legacy = await prisma.user.findUniqueOrThrow({where: {resoniteUserId: 'U-existing'}});
            await assert.rejects(users.upsertUserByAuthIdentity('auth-grid', 'U-existing', null), {status: 409});
            const after = await prisma.user.findUniqueOrThrow({where: {id: legacy.id}});
            assert.equal(after.balance.toString(), '1234.5');
            assert.equal(after.authUserId, 'auth-existing');
        });
        await t.test('accepts a verified owner without Resonite, rejects a token without an owner', async () => {
            let payload = {id: 'auth-controller-grid', resoniteUserId: null, displayName: 'Grid'};
            const controller = new AuthController(users, {verify: async () => ({payload})});
            const request = {header: () => 'Bearer test-signed-token', session: {}};
            const user = await controller.login(request);
            assert.equal(user.authUserId, 'auth-controller-grid');
            assert.equal(user.resoniteUserId, null);
            payload = {resoniteUserId: 'U-missing-owner'};
            await assert.rejects(controller.login(request), {status: 401});
        });
    } finally {
        await prisma.$disconnect();
    }
});
