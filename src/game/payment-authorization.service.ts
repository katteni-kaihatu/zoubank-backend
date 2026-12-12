import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { GameApplication, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { UserService } from '../user/user.service';
import { GamePaymentService } from './game-payment.service';

function fields(input: unknown, allowed: string[]): Record<string, unknown> {
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    Object.keys(input).some((k) => !allowed.includes(k))
  )
    throw new BadRequestException('Invalid fields');
  return input as Record<string, unknown>;
}
function integer(value: unknown, max: number) {
  if (!Number.isSafeInteger(value) || Number(value) < 1 || Number(value) > max)
    throw new BadRequestException('Invalid limit');
  return value as number;
}
const publicApp = {
  id: true,
  name: true,
  walletId: true,
  returnUrl: true,
  enabled: true,
  maxStake: true,
  maxReward: true,
  maxBonusPercent: true,
  createdAt: true,
} as const;

@Injectable()
export class PaymentAuthorizationService {
  constructor(
    private readonly db: PrismaService,
    private readonly users: UserService,
    private readonly payments: GamePaymentService,
  ) {}

  async applications(actorId: string) {
    const owner = await this.users.ownerFor(actorId);
    return this.db.gameApplication.findMany({
      where: { wallet: { OR: [{ id: owner }, { ownerId: owner }] } },
      select: publicApp,
      orderBy: { createdAt: 'desc' },
    });
  }

  async register(actorId: string, input: unknown) {
    const data = fields(input, ['name', 'walletId', 'returnUrl']);
    if (
      typeof data.name !== 'string' ||
      !data.name.trim() ||
      [...data.name.trim()].length > 80 ||
      /[\p{Cc}\p{Cf}\p{Cs}]/u.test(data.name) ||
      typeof data.walletId !== 'string' ||
      typeof data.returnUrl !== 'string' ||
      data.returnUrl.length > 2048
    )
      throw new BadRequestException();
    let url: URL;
    try {
      url = new URL(data.returnUrl);
    } catch {
      throw new BadRequestException('Invalid return URL');
    }
    if (
      url.username ||
      url.password ||
      url.hash ||
      (url.protocol !== 'https:' &&
        !(
          url.protocol === 'http:' &&
          ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
        ))
    )
      throw new BadRequestException('HTTPSの戻り先URLを指定してください');
    const wallet = await this.users.getOwnedAccount(
      actorId,
      data.walletId,
      false,
    );
    if (!['USER', 'BOT'].includes(wallet.role))
      throw new BadRequestException('この口座はアプリに利用できません');
    const apiKey = randomBytes(48).toString('base64url');
    return this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id=${wallet.id} FOR UPDATE`;
      const current = await tx.user.findUniqueOrThrow({
        where: { id: wallet.id },
      });
      if (
        (current.ownerId ?? current.id) !== (wallet.ownerId ?? wallet.id) ||
        !['USER', 'BOT'].includes(current.role)
      )
        throw new NotFoundException();
      const application = await tx.gameApplication.create({
        data: {
          name: (data.name as string).trim(),
          walletId: wallet.id,
          returnUrl: url.href,
          apiKeyHash: createHash('sha256').update(apiKey).digest('hex'),
        },
        select: publicApp,
      });
      return { application, apiKey };
    });
  }

  async disable(actorId: string, id: string) {
    const app = await this.db.gameApplication.findUnique({ where: { id } });
    if (!app) throw new NotFoundException();
    await this.users.getOwnedAccount(actorId, app.walletId, false);
    return this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "GameApplication" WHERE id=${id} FOR UPDATE`;
      if (
        await tx.gamePayment.count({
          where: {
            applicationId: id,
            OR: [
              { status: { in: ['PAID', 'STARTED'] } },
              { status: 'PENDING', expiresAt: { gt: new Date() } },
            ],
          },
        })
      )
        throw new ConflictException(
          '支払い待ち・進行中の利用を終了してください',
        );
      await tx.paymentAuthorization.updateMany({
        where: { applicationId: id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      return tx.gameApplication.update({
        where: { id },
        data: { enabled: false },
        select: publicApp,
      });
    });
  }

  async ownerForAuth(tx: Prisma.TransactionClient, authId: string) {
    const alias = await tx.userAlias.findUnique({
      where: { key: `auth:${authId}` },
    });
    const user = await tx.user.findFirst({
      where: alias ? { id: alias.userId } : { authUserId: authId },
    });
    if (!user) throw new NotFoundException();
    return user.ownerId ?? user.id;
  }

  async list(actorId: string) {
    const ownerId = await this.users.ownerFor(actorId);
    const grants = await this.db.paymentAuthorization.findMany({
      where: { ownerId },
      orderBy: { createdAt: 'desc' },
    });
    return Promise.all(
      grants.map(async (grant) => ({
        ...grant,
        remaining: grant.totalLimit - grant.used,
        application: await this.db.gameApplication.findUnique({
          where: { id: grant.applicationId },
          select: { id: true, name: true, enabled: true },
        }),
        account: await this.db.user.findUnique({
          where: { id: grant.accountId },
          select: {
            id: true,
            accountName: true,
            branchName: true,
            accountNumber: true,
          },
        }),
      })),
    );
  }

  async revoke(actorId: string, id: string) {
    const ownerId = await this.users.ownerFor(actorId);
    return this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "PaymentAuthorization" WHERE id=${id} FOR UPDATE`;
      const grant = await tx.paymentAuthorization.findUnique({ where: { id } });
      if (!grant || grant.ownerId !== ownerId) throw new NotFoundException();
      return tx.paymentAuthorization.update({
        where: { id },
        data: { revokedAt: grant.revokedAt ?? new Date() },
      });
    });
  }

  async available(app: GameApplication, paymentId: string) {
    const payment = await this.db.gamePayment.findUnique({
      where: { id: paymentId },
    });
    if (!payment || payment.applicationId !== app.id)
      throw new NotFoundException();
    let ownerId: string;
    try {
      ownerId = await this.ownerForAuth(this.db, payment.payerAuthId);
    } catch (error) {
      if (!(error instanceof NotFoundException)) throw error;
      return {
        id: null,
        remaining: 0,
        perPaymentLimit: 0,
        accountName: null,
        expiresAt: null,
        ready: false,
      };
    }
    const grants = await this.db.paymentAuthorization.findMany({
      where: {
        applicationId: app.id,
        ownerId,
        revokedAt: null,
        expiresAt: { gt: new Date() },
      },
      orderBy: { createdAt: 'desc' },
    });
    for (const grant of grants) {
      const account = await this.db.user.findUnique({
        where: { id: grant.accountId },
      });
      if (
        !account ||
        account.role !== 'USER' ||
        (account.ownerId ?? account.id) !== ownerId
      )
        continue;
      return {
        id: grant.id,
        remaining: grant.totalLimit - grant.used,
        perPaymentLimit: grant.perPaymentLimit,
        accountName: account.accountName ?? account.displayName ?? '口座',
        expiresAt: grant.expiresAt,
        ready:
          app.enabled &&
          payment.stake <= grant.perPaymentLimit &&
          payment.stake <= grant.totalLimit - grant.used,
      };
    }
    return {
      id: null,
      remaining: 0,
      perPaymentLimit: 0,
      accountName: null,
      expiresAt: null,
      ready: false,
    };
  }

  async pay(app: GameApplication, paymentId: string, input: unknown) {
    const data = fields(input, ['authorizationId']);
    if (typeof data.authorizationId !== 'string')
      throw new BadRequestException();
    return this.db.$transaction(async (tx) => {
      const payment = await tx.gamePayment.findUnique({
        where: { id: paymentId },
      });
      const grant = await tx.paymentAuthorization.findUnique({
        where: { id: data.authorizationId as string },
      });
      if (
        !payment ||
        payment.applicationId !== app.id ||
        !grant ||
        grant.applicationId !== app.id
      )
        throw new NotFoundException();
      return this.payments.approveWithin(
        tx,
        paymentId,
        grant.accountId,
        grant.id,
      );
    });
  }

  async request(app: GameApplication, input: unknown) {
    const data = fields(input, [
      'reference',
      'paymentId',
      'authorizationId',
      'additionalAmount',
      'perPaymentLimit',
      'validDays',
    ]);
    if (
      typeof data.reference !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        data.reference,
      ) ||
      typeof data.paymentId !== 'string' ||
      (data.authorizationId !== undefined &&
        typeof data.authorizationId !== 'string')
    )
      throw new BadRequestException();
    const payment = await this.db.gamePayment.findUnique({
      where: { id: data.paymentId },
    });
    if (!payment || payment.applicationId !== app.id)
      throw new NotFoundException();
    if (!app.enabled) throw new ConflictException('Application disabled');
    const grant = data.authorizationId
      ? await this.db.paymentAuthorization.findUnique({
          where: { id: data.authorizationId as string },
        })
      : null;
    if (
      data.authorizationId &&
      (!grant ||
        grant.applicationId !== app.id ||
        grant.ownerId !==
          (await this.ownerForAuth(this.db, payment.payerAuthId)))
    )
      throw new NotFoundException();
    const values = {
      applicationId: app.id,
      reference: data.reference,
      paymentId: payment.id,
      authorizationId: grant?.id ?? null,
      additionalAmount: integer(data.additionalAmount, 1000000),
      perPaymentLimit:
        grant?.perPaymentLimit ?? integer(data.perPaymentLimit ?? 500, 10000),
      validDays: integer(data.validDays ?? 30, 365),
    };
    const request = await this.db.paymentAuthorizationRequest.upsert({
      where: {
        applicationId_reference: {
          applicationId: app.id,
          reference: data.reference,
        },
      },
      update: {},
      create: {
        ...values,
        expiresAt: new Date(
          Math.min(payment.expiresAt.getTime(), Date.now() + 10 * 60000),
        ),
      },
    });
    for (const key of Object.keys(values) as (keyof typeof values)[])
      if (request[key] !== values[key])
        throw new ConflictException('Authorization reference already used');
    const origin = process.env.BANK_PUBLIC_ORIGIN ?? process.env.APP_AUDIENCE;
    const url = new URL('/authorize-payment', origin);
    url.searchParams.set('id', request.id);
    return {
      id: request.id,
      confirmationUrl: url.href,
      expiresAt: request.expiresAt.toISOString(),
    };
  }

  async consent(actorId: string, id: string) {
    const request = await this.db.paymentAuthorizationRequest.findUnique({
      where: { id },
    });
    if (!request) throw new NotFoundException();
    const payment = await this.payments.get(request.paymentId, actorId);
    const grantId = request.approvedAuthorizationId ?? request.authorizationId;
    const authorization = grantId
      ? await this.db.paymentAuthorization.findUnique({
          where: { id: grantId },
        })
      : null;
    const application = await this.db.gameApplication.findUniqueOrThrow({
      where: { id: request.applicationId },
    });
    const recipient = await this.db.user.findUniqueOrThrow({
      where: { id: application.walletId },
      select: {
        id: true,
        accountName: true,
        branchName: true,
        accountNumber: true,
        role: true,
      },
    });
    const sourceAccount = authorization
      ? await this.db.user.findUnique({
          where: { id: authorization.accountId },
          select: {
            id: true,
            accountName: true,
            branchName: true,
            accountNumber: true,
          },
        })
      : null;
    return {
      request,
      payment,
      recipient,
      sourceAccount,
      authorization: authorization
        ? {
            ...authorization,
            remaining: authorization.totalLimit - authorization.used,
          }
        : null,
    };
  }

  async approve(actorId: string, id: string, input: unknown) {
    const data = fields(input, ['accountId']);
    if (data.accountId !== undefined && typeof data.accountId !== 'string')
      throw new BadRequestException();
    await this.consent(actorId, id);
    return this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "PaymentAuthorizationRequest" WHERE id=${id} FOR UPDATE`;
      const request = await tx.paymentAuthorizationRequest.findUniqueOrThrow({
        where: { id },
      });
      await tx.$queryRaw`SELECT id FROM "GamePayment" WHERE id=${request.paymentId} FOR UPDATE`;
      const payment = await tx.gamePayment.findUniqueOrThrow({
        where: { id: request.paymentId },
        include: { application: true },
      });
      const ownerId = await this.ownerForAuth(tx, payment.payerAuthId);
      const actor = await tx.user.findUniqueOrThrow({ where: { id: actorId } });
      if ((actor.ownerId ?? actor.id) !== ownerId)
        throw new NotFoundException();
      if (request.approvedAt)
        return {
          payment: this.payments.describe(payment),
          authorization: await tx.paymentAuthorization.findUnique({
            where: { id: request.approvedAuthorizationId! },
          }),
        };
      if (
        request.expiresAt.getTime() <= Date.now() ||
        payment.status !== 'PENDING' ||
        payment.expiresAt.getTime() <= Date.now() ||
        !payment.application.enabled
      )
        throw new ConflictException('Payment expired or unavailable');
      let grant;
      if (request.authorizationId) {
        await tx.$queryRaw`SELECT id FROM "PaymentAuthorization" WHERE id=${request.authorizationId} FOR UPDATE`;
        grant = await tx.paymentAuthorization.findUniqueOrThrow({
          where: { id: request.authorizationId },
        });
        if (
          grant.applicationId !== request.applicationId ||
          grant.ownerId !== ownerId ||
          grant.revokedAt ||
          grant.expiresAt.getTime() <= Date.now()
        )
          throw new ConflictException('PAYMENT_AUTHORIZATION_REQUIRED');
        if (data.accountId && data.accountId !== grant.accountId)
          throw new BadRequestException('支払口座は変更できません');
        if (grant.totalLimit + request.additionalAmount > 2147483647)
          throw new BadRequestException('Limit too large');
        grant = await tx.paymentAuthorization.update({
          where: { id: grant.id },
          data: { totalLimit: { increment: request.additionalAmount } },
        });
      } else {
        if (typeof data.accountId !== 'string')
          throw new BadRequestException('支払口座を選択してください');
        grant = await tx.paymentAuthorization.create({
          data: {
            applicationId: request.applicationId,
            ownerId,
            accountId: data.accountId,
            totalLimit: request.additionalAmount,
            perPaymentLimit: request.perPaymentLimit,
            expiresAt: new Date(Date.now() + request.validDays * 86400000),
          },
        });
      }
      const paid = await this.payments.approveWithin(
        tx,
        payment.id,
        grant.accountId,
        grant.id,
      );
      await tx.paymentAuthorizationRequest.update({
        where: { id },
        data: { approvedAuthorizationId: grant.id, approvedAt: new Date() },
      });
      return {
        payment: paid,
        authorization: await tx.paymentAuthorization.findUniqueOrThrow({
          where: { id: grant.id },
        }),
      };
    });
  }
}
