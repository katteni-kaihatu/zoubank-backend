const test = require('node:test');
const assert = require('node:assert/strict');
const {Prisma} = require('@prisma/client');
const {PrismaService} = require('../dist/prisma/prisma.service');
const {UserService} = require('../dist/user/user.service');
const {AuthController} = require('../dist/auth/auth.controller');

test('Auth account ownership with PostgreSQL', async t => {
    assert.match(process.env.DATABASE_URL ?? '', /\/bank_test(?:\?|$)/, 'Use only the isolated bank_test database');
    const prisma = new PrismaService();
    await prisma.userAlias.deleteMany();
    await prisma.transaction.deleteMany();
    await prisma.user.deleteMany({where: {ownerId: {not: null}}});
    await prisma.user.deleteMany();
    await prisma.user.create({data: {id: 'ADMIN', resoniteUserId: 'ADMIN', role: 'ADMIN', branchName: '本店', accountNumber: '00000000', balance: 0}});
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
        await t.test('removes only the zero wallet and preserves balances, history and old IDs', async () => {
            const original = await users.upsertUserByAuthIdentity('auth-shared-old', 'U-shared', 'Old');
            await prisma.user.update({where: {id: original.id}, data: {balance: '987.5'}});
            const duplicate = await users.upsertUserByAuthIdentity('auth-shared-grid', null, 'Grid');
            const tx = await prisma.transaction.create({data: {senderUserId: duplicate.id, recipientUserId: original.id, amount: '0', externalData: {memo: 'retained'}}});
            const merged = await users.reconcileAuthIdentity('auth-shared-old', ['auth-shared-grid'], 'U-shared', 'Shared');
            assert.equal(merged.id, original.id);
            assert.equal(merged.balance.toString(), '987.5');
            assert.equal(merged.accountNumber, original.accountNumber);
            assert.equal(await prisma.user.findUnique({where: {id: duplicate.id}}), null);
            assert.equal((await users.getUserById(duplicate.id)).id, original.id);
            assert.equal((await users.getUserByAuthId('auth-shared-grid')).id, original.id);
            const transaction = await prisma.transaction.findUniqueOrThrow({where: {id: tx.id}});
            assert.equal(transaction.senderUserId, original.id);
            assert.equal(transaction.recipientUserId, original.id);
            assert.equal((await users.upsertUserByAuthIdentity('auth-shared-grid', null, null)).id, original.id);
            assert.equal((await users.getUserById(original.id)).authUserId, 'auth-shared-old');
        });
        await t.test('refuses to delete either wallet when both balances are nonzero', async () => {
            const a = await users.upsertUserByAuthIdentity('auth-two-a', null, 'A');
            const b = await users.upsertUserByAuthIdentity('auth-two-b', null, 'B');
            await prisma.user.updateMany({where: {id: {in: [a.id,b.id]}}, data: {balance: '10'}});
            await assert.rejects(users.reconcileAuthIdentity('auth-two-a', ['auth-two-b'], null, 'Both'), {status: 409});
            assert.equal(await prisma.user.count({where: {id: {in: [a.id,b.id]}}}), 2);
            assert.equal((await users.getUserById(a.id)).balance.toString(), '10');
        });
    } finally {
        await prisma.$disconnect();
    }
});
