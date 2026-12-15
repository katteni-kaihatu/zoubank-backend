import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Headers,
  HttpException,
  Post,
  Session,
  NotFoundException,
} from '@nestjs/common';
import { UserService } from '../user/user.service';
import { SessionData } from 'express-session';
import { Prisma } from '@prisma/client';
import { TransactionService } from './transaction.service';
import { createHash } from 'node:crypto';
import { ApiKeyService } from '../user/api-key.service';

@Controller('transaction')
export class TransactionController {
  constructor(
    private readonly userService: UserService,
    private readonly transactionService: TransactionService,
    private readonly keys: ApiKeyService,
  ) {}
  @Post('/')
  async createTransaction(
    @Session() session: SessionData,
    @Headers('Authorization') authHeader: string,
    @Body() data: Record<string, unknown>,
  ) {
    const token = authHeader?.split('Bearer ')[1];
    const sessionUser = session.user?.id
      ? await this.userService.getUserById(session.user.id)
      : null;
    const scopedKey =
      !sessionUser && token?.startsWith('zbk_')
        ? await this.keys.authenticate(authHeader, 'transfer:write')
        : null;
    const apiUser =
      scopedKey?.account ??
      (token
        ? await this.userService.findUserByAPITokenHash(
            createHash('sha256').update(token).digest('hex'),
          )
        : null);
    const actor = sessionUser ?? apiUser;
    if (!actor) throw new HttpException('Unauthorized', 401);
    if (!data || typeof data !== 'object' || Array.isArray(data))
      throw new BadRequestException('Invalid transfer');
    let idempotencyKey: string | undefined;
    if (data.idempotencyKey !== undefined) {
      if (
        typeof data.idempotencyKey !== 'string' ||
        !/^[A-Za-z0-9._:-]{1,128}$/.test(data.idempotencyKey)
      )
        throw new BadRequestException('Invalid idempotencyKey');
      idempotencyKey = data.idempotencyKey;
    }
    const senderId = data.senderId ?? apiUser?.id ?? sessionUser?.id;
    if (typeof senderId !== 'string' || !senderId)
      throw new BadRequestException('Sender is required');
    if (typeof data.amount !== 'string' && typeof data.amount !== 'number')
      throw new BadRequestException('Invalid amount');
    let amount: Prisma.Decimal;
    try {
      if (
        typeof data.amount === 'string' &&
        !/^\d+(?:\.\d+)?$/.test(data.amount)
      )
        throw new Error('Invalid amount');
      amount = new Prisma.Decimal(data.amount);
      if (
        !amount.isFinite() ||
        !amount.greaterThan(0) ||
        !/^\d{1,35}(?:\.\d{1,30})?$/.test(amount.toFixed())
      )
        throw new Error('Invalid amount');
    } catch {
      throw new BadRequestException('金額は0より大きい数値にしてください');
    }
    if (data.memo !== undefined && typeof data.memo !== 'string')
      throw new BadRequestException('Invalid memo');
    if (
      data.customData !== undefined &&
      (!data.customData ||
        typeof data.customData !== 'object' ||
        Array.isArray(data.customData))
    )
      throw new BadRequestException('Invalid customData');
    const ownerId = sessionUser
      ? await this.userService.ownerFor(sessionUser.id)
      : actor.id;
    const source = await this.userService.getUserByUnknownId(senderId);
    if (!source) throw new HttpException('Sender not found', 404);
    if (
      (scopedKey || actor.role !== 'ADMIN') &&
      source.id !== ownerId &&
      !(sessionUser && source.ownerId === ownerId)
    )
      throw new ForbiddenException('Sender account is not owned');
    const hasId = data.recipientId !== undefined;
    const hasAddress = data.recipient !== undefined;
    if (hasId === hasAddress)
      throw new BadRequestException('Specify one recipient');
    let destination:
      | Awaited<ReturnType<UserService['getUserById']>>
      | Awaited<ReturnType<UserService['resolveAccount']>>;
    if (hasAddress) {
      if (
        !data.recipient ||
        typeof data.recipient !== 'object' ||
        Array.isArray(data.recipient) ||
        'id' in data.recipient
      )
        throw new BadRequestException('Invalid recipient address');
      destination = await this.userService.resolveAccount(
        data.recipient as Record<string, unknown>,
      );
    } else {
      if (
        typeof data.recipientId !== 'string' ||
        !data.recipientId ||
        data.recipientId.length > 2048
      )
        throw new BadRequestException('Invalid recipient');
      try {
        destination = await this.userService.resolveAccount({
          id: data.recipientId,
        });
      } catch (error) {
        // Preserve automatic opening only for the legacy direct Resonite API.
        if (
          !(error instanceof NotFoundException) ||
          !data.recipientId.startsWith('U-')
        )
          throw error;
        destination = await this.userService.createUser({
          resoniteUserId: data.recipientId,
        });
      }
    }
    if (source.id === destination.id)
      throw new BadRequestException('同じ口座には送金できません');
    const transaction = await this.transactionService.createTransaction(
      source,
      { id: destination.id, role: 'USER' },
      amount,
      {
        memo: data.memo ?? '',
        customData: data.customData ?? {},
      } as Prisma.InputJsonValue,
      {
        id: ownerId,
        role: scopedKey ? 'USER' : actor.role,
        allowOwnedAccounts: !!sessionUser,
        ...(scopedKey ? { apiKeyId: scopedKey.keyId } : {}),
      },
      idempotencyKey,
    );
    return { message: 'Transaction completed', transactionId: transaction.id };
  }
}
