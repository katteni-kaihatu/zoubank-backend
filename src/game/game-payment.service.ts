import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
  ForbiddenException,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { GameApplication, GamePayment, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { UserService } from '../user/user.service';

type PaymentWithApp = GamePayment & { application: GameApplication };

function paymentText(value: unknown, limit: number, singleLine = false) {
  if (value === undefined) return null;
  if (typeof value !== 'string')
    throw new BadRequestException('Invalid payment text');
  const text = value.replace(/\r\n?/g, '\n').trim();
  if (
    Array.from(text).length > limit ||
    /\p{Cc}/u.test(text.replace(/[\n\t]/g, '')) ||
    (singleLine && (!text || /[\n\t\u2028\u2029]/.test(text)))
  )
    throw new BadRequestException('Invalid payment text');
  return text || null;
}

@Injectable()
export class GamePaymentService {
  constructor(
    private readonly db: PrismaService,
    private readonly users: UserService,
  ) {}

  async authenticate(header?: string) {
    const token = /^Bearer ([A-Za-z0-9_-]{32,256})$/.exec(header ?? '')?.[1];
    if (!token) throw new UnauthorizedException();
    const application = await this.db.gameApplication.findUnique({
      where: { apiKeyHash: createHash('sha256').update(token).digest('hex') },
    });
    if (!application?.enabled) throw new UnauthorizedException();
    return application;
  }

  checkOrigin(origin?: string) {
    const expected = process.env.BANK_PUBLIC_ORIGIN ?? process.env.APP_AUDIENCE;
    if (!expected || origin !== new URL(expected).origin)
      throw new ForbiddenException('Invalid origin');
  }

  describe(payment: PaymentWithApp) {
    const returnUrl = new URL(payment.application.returnUrl);
    returnUrl.searchParams.set(
      payment.application.referenceParameter,
      payment.reference,
    );
    return {
      id: payment.id,
      reference: payment.reference,
      applicationName: payment.application.name,
      title: payment.title ?? payment.application.name,
      description: payment.description,
      stake: payment.stake,
      rewardLimit: payment.rewardLimit,
      status: payment.status,
      payout: payment.payout === null ? null : Number(payment.payout),
      bonusPercent: payment.bonusPercent,
      bonusCount: payment.bonusCount,
      expiresAt: payment.expiresAt.toISOString(),
      returnUrl: returnUrl.href,
    };
  }

  async find(id: string) {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new NotFoundException();
    const payment = await this.db.gamePayment.findUnique({
      where: { id },
      include: { application: true },
    });
    if (!payment) throw new NotFoundException();
    return payment;
  }

  async assertOwner(payment: GamePayment, actorId: string) {
    const expected = await this.users.getUserByAuthId(payment.payerAuthId);
    const actorOwner = await this.users.ownerFor(actorId);
    if (!expected || (expected.ownerId ?? expected.id) !== actorOwner)
      throw new NotFoundException();
    return actorOwner;
  }

  async get(id: string, actorId?: string, application?: GameApplication) {
    const payment = await this.find(id);
    if (application) {
      if (payment.applicationId !== application.id)
        throw new NotFoundException();
    } else {
      if (!actorId) throw new UnauthorizedException();
      await this.assertOwner(payment, actorId);
    }
    return this.describe(payment);
  }

  async create(application: GameApplication, data: Record<string, unknown>) {
    if (
      !data ||
      Object.keys(data).some(
        (k) =>
          ![
            'reference',
            'payerAuthId',
            'stake',
            'rewardLimit',
            'bonusPercent',
            'title',
            'description',
          ].includes(k),
      ) ||
      typeof data.reference !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        data.reference,
      ) ||
      typeof data.payerAuthId !== 'string' ||
      !data.payerAuthId ||
      data.payerAuthId.length > 128 ||
      !Number.isSafeInteger(data.stake) ||
      (data.stake as number) < 1 ||
      (data.stake as number) > application.maxStake ||
      !Number.isSafeInteger(data.rewardLimit) ||
      (data.rewardLimit as number) < (data.stake as number) ||
      (data.rewardLimit as number) > application.maxReward ||
      ![0, 1, 5, 25].includes((data.bonusPercent ?? 0) as number) ||
      ((data.bonusPercent ?? 0) as number) > application.maxBonusPercent
    )
      throw new BadRequestException('Invalid game payment');
    const input = {
      reference: data.reference,
      payerAuthId: data.payerAuthId,
      stake: data.stake as number,
      rewardLimit: data.rewardLimit as number,
      bonusPercent: (data.bonusPercent ?? 0) as number,
      title: paymentText(data.title, 120, true),
      description: paymentText(data.description, 2000),
    };
    const payment = await this.db.gamePayment
      .upsert({
        where: {
          applicationId_reference: {
            applicationId: application.id,
            reference: input.reference,
          },
        },
        update: {},
        create: {
          ...input,
          id: randomUUID(),
          applicationId: application.id,
          expiresAt: new Date(Date.now() + 15 * 60 * 1000),
        },
        include: { application: true },
      })
      .catch(async (error) => {
        if (
          !(error instanceof Prisma.PrismaClientKnownRequestError) ||
          error.code !== 'P2002'
        )
          throw error;
        return this.db.gamePayment.findUniqueOrThrow({
          where: {
            applicationId_reference: {
              applicationId: application.id,
              reference: input.reference,
            },
          },
          include: { application: true },
        });
      });
    if (
      payment.payerAuthId !== input.payerAuthId ||
      payment.stake !== input.stake ||
      payment.rewardLimit !== input.rewardLimit ||
      payment.bonusPercent !== input.bonusPercent ||
      payment.title !== input.title ||
      payment.description !== input.description
    ) {
      throw new ConflictException('The payment reference is already in use');
    }
    return this.describe(payment);
  }

  private async locked(tx: Prisma.TransactionClient, id: string) {
    await tx.$queryRaw`SELECT id FROM "GamePayment" WHERE id = ${id} FOR UPDATE`;
    const payment = await tx.gamePayment.findUnique({
      where: { id },
      include: { application: true },
    });
    if (!payment) throw new NotFoundException();
    return payment;
  }

  private async move(
    tx: Prisma.TransactionClient,
    payment: PaymentWithApp,
    senderId: string,
    recipientId: string,
    amount: number,
    kind: string,
    issue = false,
  ) {
    if (!amount) return;
    if (senderId === recipientId)
      throw new BadRequestException('Invalid game wallet');
    const ids = [senderId, recipientId].sort();
    await tx.$queryRaw(
      Prisma.sql`SELECT id FROM "User" WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`,
    );
    const sender = await tx.user.findUnique({ where: { id: senderId } });
    const recipient = await tx.user.findUnique({ where: { id: recipientId } });
    if (!sender || !recipient || (issue && sender.role !== 'BOT'))
      throw new BadRequestException('Invalid game wallet');
    if (!issue) {
      const result = await tx.user.updateMany({
        where: { id: senderId, balance: { gte: amount } },
        data: { balance: { decrement: amount } },
      });
      if (result.count !== 1)
        throw new BadRequestException('口座残高が不足しています');
    }
    await tx.user.update({
      where: { id: recipientId },
      data: { balance: { increment: amount } },
    });
    await tx.transaction.create({
      data: {
        senderUserId: senderId,
        recipientUserId: recipientId,
        amount,
        externalData: {
          memo: `${payment.title ?? payment.application.name} ${kind}`,
          customData: {
            gamePaymentId: payment.id,
            reference: payment.reference,
            kind,
          },
        },
      },
    });
  }

  async approve(id: string, actorId: string, data: Record<string, unknown>) {
    if (
      !data ||
      Array.isArray(data) ||
      Object.keys(data).some((k) => k !== 'accountId') ||
      (data.accountId !== undefined && typeof data.accountId !== 'string')
    )
      throw new BadRequestException();
    const ownerId = await this.assertOwner(await this.find(id), actorId);
    const sourceId =
      typeof data.accountId === 'string' ? data.accountId : ownerId;
    await this.users.getOwnedAccount(actorId, sourceId);
    return this.db.$transaction(async (tx) => {
      const payment = await this.locked(tx, id);
      // Recheck the verified Auth alias under the same transaction that moves money.
      const alias = await tx.userAlias.findUnique({
        where: { key: `auth:${payment.payerAuthId}` },
      });
      const expected = await tx.user.findFirst({
        where: alias
          ? { id: alias.userId }
          : { authUserId: payment.payerAuthId },
      });
      const source = await tx.user.findUnique({ where: { id: sourceId } });
      if (
        !expected ||
        !source ||
        (source.ownerId ?? source.id) !== (expected.ownerId ?? expected.id)
      )
        throw new NotFoundException();
      if (payment.status !== 'PENDING') {
        if (payment.payerId !== sourceId) throw new ConflictException();
        return this.describe(payment);
      }
      if (
        !payment.application.enabled ||
        payment.expiresAt.getTime() <= Date.now()
      )
        throw new ConflictException('Payment expired');
      const bot = await tx.user.findUnique({
        where: { id: payment.application.walletId },
      });
      if (bot?.role !== 'BOT')
        throw new ConflictException('Game wallet unavailable');
      await this.move(tx, payment, sourceId, bot.id, payment.stake, '参加費');
      return this.describe(
        await tx.gamePayment.update({
          where: { id },
          data: { status: 'PAID', payerId: sourceId },
          include: { application: true },
        }),
      );
    });
  }

  async transition(
    id: string,
    app: GameApplication,
    action: 'start' | 'settle' | 'refund' | 'cancel',
    amount?: number,
    bonusCount = 0,
  ) {
    return this.db.$transaction(async (tx) => {
      const payment = await this.locked(tx, id);
      if (payment.applicationId !== app.id) throw new NotFoundException();
      if (action === 'cancel') {
        if (payment.status !== 'PENDING') return this.describe(payment);
        return this.describe(
          await tx.gamePayment.update({
            where: { id },
            data: { status: 'CANCELLED' },
            include: { application: true },
          }),
        );
      }
      if (action === 'start') {
        if (payment.status === 'STARTED' || payment.status === 'SETTLED')
          return this.describe(payment);
        if (payment.status !== 'PAID')
          throw new ConflictException('Payment not approved');
        return this.describe(
          await tx.gamePayment.update({
            where: { id },
            data: { status: 'STARTED' },
            include: { application: true },
          }),
        );
      }
      if (action === 'settle') {
        if (
          !Number.isSafeInteger(amount) ||
          amount! < 0 ||
          amount! > payment.rewardLimit ||
          !Number.isSafeInteger(bonusCount) ||
          bonusCount < 0 ||
          bonusCount > 2147483647 ||
          (bonusCount > 0 && payment.bonusPercent === 0)
        )
          throw new BadRequestException('Invalid reward');
        const unit = [1, 5].includes(payment.bonusPercent)
          ? Math.floor((payment.stake * payment.bonusPercent) / 100)
          : (payment.stake * payment.bonusPercent) / 100;
        const total = amount! + unit * bonusCount;
        if (!Number.isSafeInteger(total * 4))
          throw new BadRequestException('Invalid reward');
        if (payment.status === 'SETTLED') {
          if (
            Number(payment.payout) !== total ||
            payment.bonusCount !== bonusCount
          )
            throw new ConflictException('Reward already settled');
          return this.describe(payment);
        }
        if (payment.status !== 'STARTED' || !payment.payerId)
          throw new ConflictException();
        await this.move(
          tx,
          payment,
          app.walletId,
          payment.payerId,
          total,
          '報酬',
          true,
        );
        return this.describe(
          await tx.gamePayment.update({
            where: { id },
            data: { status: 'SETTLED', payout: total, bonusCount },
            include: { application: true },
          }),
        );
      }
      if (payment.status === 'REFUNDED') return this.describe(payment);
      if (!['PAID', 'STARTED'].includes(payment.status) || !payment.payerId)
        throw new ConflictException();
      await this.move(
        tx,
        payment,
        app.walletId,
        payment.payerId,
        payment.stake,
        '返金',
      );
      return this.describe(
        await tx.gamePayment.update({
          where: { id },
          data: { status: 'REFUNDED', payout: payment.stake },
          include: { application: true },
        }),
      );
    });
  }
}
