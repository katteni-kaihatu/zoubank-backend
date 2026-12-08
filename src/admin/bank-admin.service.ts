import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { TransactionService } from '../transaction/transaction.service';
import { inputObject, positiveAmount, textField } from '../user/account-access';
import { UserService } from '../user/user.service';
import { burnBalanceWithin } from '../transaction/ledger';

const accountSelection = {
  id: true,
  accountName: true,
  displayName: true,
  branchName: true,
  accountNumber: true,
  resoniteUserId: true,
  balance: true,
  role: true,
  ownerId: true,
} as const;
const requestSelection = { account: { select: accountSelection } } as const;
const transactionPartySelection = {
  id: true,
  accountName: true,
  displayName: true,
  branchName: true,
  accountNumber: true,
  resoniteUserId: true,
} as const;
const configuredIds = (value?: string) =>
  (value ?? '').split(/[\s,]+/).filter(Boolean);

@Injectable()
export class BankAdminService {
  constructor(
    private readonly db: PrismaService,
    private readonly users: UserService,
    private readonly transfers: TransactionService,
  ) {}

  async administrator(actorId: string, required = true) {
    const ownerId = await this.users.ownerFor(actorId);
    const owner = await this.db.user.findUniqueOrThrow({
      where: { id: ownerId },
    });
    const allowed =
      owner.role === 'ADMIN' ||
      configuredIds(process.env.BANK_ADMIN_ACCOUNT_IDS).includes(owner.id) ||
      (!!owner.authUserId &&
        configuredIds(process.env.BANK_ADMIN_AUTH_IDS).includes(
          owner.authUserId,
        ));
    if (!allowed && required)
      throw new ForbiddenException('銀行の管理権限が必要です');
    return { id: owner.id, isAdmin: allowed };
  }

  async requestsFor(actorId: string, accountId: string) {
    await this.users.getOwnedAccount(actorId, accountId);
    return this.db.botRoleRequest.findMany({
      where: { accountId },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
  }

  async requestRole(actorId: string, accountId: string, value: unknown) {
    const body = inputObject(value, ['reason']);
    const reason = textField(body.reason, 1000, false, true);
    const ownerId = await this.users.ownerFor(actorId);
    return this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id=${accountId} FOR UPDATE`;
      const account = await tx.user.findUnique({ where: { id: accountId } });
      if (!account || (account.id !== ownerId && account.ownerId !== ownerId))
        throw new NotFoundException('Account not owned');
      if (account.role !== 'USER')
        throw new ConflictException('通常口座からのみ申請できます');
      if (
        await tx.botRoleRequest.findFirst({
          where: { accountId, status: 'PENDING' },
        })
      )
        throw new ConflictException('この口座は申請中です');
      return tx.botRoleRequest.create({
        data: { accountId, requestedById: ownerId, reason },
      });
    });
  }

  async accounts(actorId: string, query: unknown) {
    await this.administrator(actorId);
    const q = textField(query ?? '', 100, true);
    return this.db.user.findMany({
      where: q
        ? {
            OR: [
              { id: q },
              { accountName: { contains: q, mode: 'insensitive' } },
              { displayName: { contains: q, mode: 'insensitive' } },
              { branchName: { contains: q, mode: 'insensitive' } },
              { accountNumber: { contains: q } },
            ],
          }
        : {},
      select: accountSelection,
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
  }

  async requests(actorId: string) {
    await this.administrator(actorId);
    const requests = await this.db.botRoleRequest.findMany({
      include: requestSelection,
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    const requesters = await this.db.user.findMany({
      where: {
        id: {
          in: [...new Set(requests.map((request) => request.requestedById))],
        },
      },
      select: accountSelection,
    });
    return requests.map((request) => ({
      ...request,
      requester:
        requesters.find((owner) => owner.id === request.requestedById) ?? null,
    }));
  }

  async account(
    actorId: string,
    accountId: string,
    query: Record<string, unknown>,
  ) {
    await this.administrator(actorId);
    const direction = query.direction ?? 'all';
    if (!['all', 'incoming', 'outgoing'].includes(direction as string))
      throw new BadRequestException('Invalid direction');
    const integer = (value: unknown, max: number) => {
      if (
        typeof value !== 'string' ||
        !/^[1-9]\d*$/.test(value) ||
        !Number.isSafeInteger(Number(value)) ||
        Number(value) > max
      )
        throw new BadRequestException('Invalid pagination');
      return Number(value);
    };
    const limit = query.limit === undefined ? 20 : integer(query.limit, 100);
    const cursor =
      query.cursor === undefined
        ? undefined
        : integer(query.cursor, 2147483647);
    const account = await this.db.user.findUnique({
      where: { id: accountId },
      select: accountSelection,
    });
    if (!account) throw new NotFoundException('Account not found');
    const entries = await this.db.transaction.findMany({
      where: {
        ...(direction === 'incoming'
          ? { recipientUserId: accountId }
          : direction === 'outgoing'
            ? { senderUserId: accountId }
            : {
                OR: [
                  { senderUserId: accountId },
                  { recipientUserId: accountId },
                ],
              }),
        ...(cursor === undefined ? {} : { id: { lt: cursor } }),
      },
      orderBy: { id: 'desc' },
      take: limit + 1,
      select: {
        id: true,
        amount: true,
        createdAt: true,
        kind: true,
        issuedAmount: true,
        burnedAmount: true,
        senderUserId: true,
        recipientUserId: true,
        externalData: true,
        sender: { select: transactionPartySelection },
        recipient: { select: transactionPartySelection },
      },
    });
    return {
      account,
      transactions: entries.slice(0, limit),
      nextCursor: entries.length > limit ? entries[limit - 1].id : null,
    };
  }

  async actions(actorId: string) {
    await this.administrator(actorId);
    return this.db.bankAdminAction.findMany({
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
  }

  async review(
    actorId: string,
    requestId: string,
    decision: string,
    value: unknown,
  ) {
    const administrator = await this.administrator(actorId);
    if (decision !== 'approve' && decision !== 'reject')
      throw new BadRequestException('Invalid decision');
    const note = textField(
      inputObject(value ?? {}, ['note']).note,
      1000,
      true,
      true,
    );
    const status = decision === 'approve' ? 'APPROVED' : 'REJECTED';
    return this.db.$transaction(async (tx) => {
      const request = await tx.botRoleRequest.findUnique({
        where: { id: requestId },
      });
      if (!request) throw new NotFoundException('Request not found');
      await tx.$queryRaw`SELECT id FROM "User" WHERE id=${request.accountId} FOR UPDATE`;
      const current = await tx.botRoleRequest.findUniqueOrThrow({
        where: { id: requestId },
      });
      if (current.status === status) return current;
      if (current.status !== 'PENDING')
        throw new ConflictException('この申請は処理済みです');
      const account = await tx.user.findUniqueOrThrow({
        where: { id: request.accountId },
      });
      if (decision === 'approve') {
        if (
          account.role !== 'USER' ||
          (account.ownerId ?? account.id) !== request.requestedById
        )
          throw new ConflictException('口座の所有者または種類が変わっています');
        const burned = await burnBalanceWithin(tx, account.id, {
          memo: 'BOT口座への変更に伴う残高の焼却',
          customData: { administratorId: administrator.id, requestId },
        });
        if (burned) {
          await tx.bankAdminAction.create({
            data: {
              actorId: administrator.id,
              accountId: account.id,
              kind: 'BURN_BALANCE',
              transactionId: burned.id,
              details: { amount: burned.amount.toString(), requestId },
            },
          });
        }
        await tx.user.update({
          where: { id: account.id },
          data: { role: 'BOT' },
        });
      }
      const reviewed = await tx.botRoleRequest.update({
        where: { id: requestId },
        data: {
          status,
          reviewedAt: new Date(),
          reviewedById: administrator.id,
          reviewNote: note || null,
        },
      });
      await tx.bankAdminAction.create({
        data: {
          actorId: administrator.id,
          accountId: account.id,
          kind: status === 'APPROVED' ? 'APPROVE_BOT' : 'REJECT_BOT',
          details: { requestId, note },
        },
      });
      return reviewed;
    });
  }

  async demote(actorId: string, accountId: string) {
    const administrator = await this.administrator(actorId);
    return this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id=${accountId} FOR UPDATE`;
      const account = await tx.user.findUnique({ where: { id: accountId } });
      if (!account) throw new NotFoundException('Account not found');
      if (account.role === 'ADMIN')
        throw new ConflictException('管理口座は変更できません');
      if (account.role === 'BOT') {
        await tx.user.update({
          where: { id: accountId },
          data: { role: 'USER' },
        });
        await tx.bankAdminAction.create({
          data: {
            actorId: administrator.id,
            accountId,
            kind: 'DEMOTE_BOT',
            details: {},
          },
        });
      }
      return tx.user.findUniqueOrThrow({
        where: { id: accountId },
        select: accountSelection,
      });
    });
  }

  async fund(actorId: string, accountId: string, value: unknown) {
    const administrator = await this.administrator(actorId);
    const body = inputObject(value, ['requestId', 'amount', 'note']);
    if (
      typeof body.requestId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        body.requestId,
      )
    )
      throw new BadRequestException('Invalid requestId');
    const requestId = body.requestId.toLowerCase();
    const amount = positiveAmount(body.amount);
    const note = textField(body.note, 1000, false, true);
    const result = (action: {
      actorId: string;
      accountId: string;
      details: Prisma.JsonValue;
      transactionId: number | null;
    }) => {
      const details = action.details as { amount?: string; note?: string };
      if (
        action.actorId !== administrator.id ||
        action.accountId !== accountId ||
        details.amount !== amount.toString() ||
        details.note !== note
      )
        throw new ConflictException('別の入金で使用済みのrequestIdです');
      return {
        accountId,
        transactionId: action.transactionId,
        amount: amount.toString(),
      };
    };
    try {
      return await this.db.$transaction(async (tx) => {
        // Serialize all grants at the reserve account so repeated IDs cannot issue twice.
        await tx.user.upsert({
          where: { id: 'ADMIN' },
          update: {},
          create: {
            id: 'ADMIN',
            role: 'ADMIN',
            accountName: '管理口座',
            branchName: '銀行管理',
            accountNumber: '0000000',
            balance: 0,
          },
        });
        const ids = ['ADMIN', accountId].sort();
        await tx.$queryRaw(
          Prisma.sql`SELECT id FROM "User" WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`,
        );
        const previous = await tx.bankAdminAction.findUnique({
          where: { requestId },
        });
        if (previous) return result(previous);
        const reserve = await tx.user.findUniqueOrThrow({
          where: { id: 'ADMIN' },
        });
        if (reserve.role !== 'ADMIN')
          throw new ConflictException('管理口座の設定を確認してください');
        const account = await tx.user.findUnique({ where: { id: accountId } });
        if (!account) throw new NotFoundException('Account not found');
        if (account.role !== 'USER')
          throw new ConflictException('残高制の通常口座に入金してください');
        const transaction = await this.transfers.createWithin(
          tx,
          reserve,
          account,
          amount,
          {
            memo: `管理者からの入金: ${note}`,
            customData: {
              administratorId: administrator.id,
              fundingRequestId: requestId,
            },
          },
          { id: administrator.id, role: 'ADMIN', allowOwnedAccounts: false },
        );
        const action = await tx.bankAdminAction.create({
          data: {
            actorId: administrator.id,
            accountId,
            kind: 'FUND',
            requestId,
            transactionId: transaction.id,
            details: { amount: amount.toString(), note },
          },
        });
        return result(action);
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const previous = await this.db.bankAdminAction.findUnique({
          where: { requestId },
        });
        if (previous) return result(previous);
      }
      throw error;
    }
  }
}
