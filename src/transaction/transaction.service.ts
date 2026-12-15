import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma, User } from '@prisma/client';
import { isDeepStrictEqual } from 'node:util';
import { recordTransferWithin } from './ledger';

export type TransferActor = {
  id: string;
  role: string;
  allowOwnedAccounts: boolean;
  apiKeyId?: string;
};
@Injectable()
export class TransactionService {
  constructor(private readonly prismaService: PrismaService) {}
  async createTransaction(
    fromUser: Pick<User, 'id' | 'role'>,
    toUser: Pick<User, 'id' | 'role'>,
    amount: Prisma.Decimal,
    externalData: Prisma.InputJsonValue,
    actor?: TransferActor,
    idempotencyKey?: string,
  ) {
    if (
      !amount.isFinite() ||
      !amount.greaterThan(0) ||
      fromUser.id === toUser.id
    )
      throw new BadRequestException('Invalid transfer');
    return this.prismaService.$transaction((tx) =>
      this.createWithin(
        tx,
        fromUser,
        toUser,
        amount,
        externalData,
        actor,
        idempotencyKey,
      ),
    );
  }

  async createWithin(
    tx: Prisma.TransactionClient,
    fromUser: Pick<User, 'id' | 'role'>,
    toUser: Pick<User, 'id' | 'role'>,
    amount: Prisma.Decimal,
    externalData: Prisma.InputJsonValue,
    actor?: TransferActor,
    idempotencyKey?: string,
  ) {
    if (
      !amount.isFinite() ||
      !amount.greaterThan(0) ||
      fromUser.id === toUser.id
    )
      throw new BadRequestException('Invalid transfer');
    const ids = [fromUser.id, toUser.id].sort();
    await tx.$queryRaw(
      Prisma.sql`SELECT id FROM "User" WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`,
    );
    const source = await tx.user.findUnique({ where: { id: fromUser.id } });
    const destination = await tx.user.findUnique({
      where: { id: toUser.id },
    });
    if (!source || !destination)
      throw new NotFoundException('Account not found');
    if (actor?.apiKeyId) {
      const key = await tx.accountApiKey.findUnique({
        where: { id: actor.apiKeyId },
      });
      if (
        !key ||
        key.accountId !== source.id ||
        key.revokedAt ||
        (key.expiresAt && key.expiresAt.getTime() <= Date.now())
      )
        throw new UnauthorizedException('Invalid API key');
      if (!key.scopes.includes('transfer:write'))
        throw new ForbiddenException('API key scope is missing');
    }
    if (
      actor &&
      actor.role !== 'ADMIN' &&
      source.id !== actor.id &&
      !(actor.allowOwnedAccounts && source.ownerId === actor.id)
    )
      throw new ForbiddenException('Sender account is not owned');
    // The sending account is locked above. Check permissions even for replays,
    // then commit the receipt and the balance changes in the same transaction.
    if (idempotencyKey === undefined)
      return recordTransferWithin(
        tx,
        source,
        destination,
        amount,
        externalData,
      );
    const request = { senderId: source.id, key: idempotencyKey };
    const prior = await tx.transferRequest.findUnique({
      where: { senderId_key: request },
      include: { transaction: true },
    });
    if (prior) {
      const transfer = prior.transaction;
      if (
        transfer.recipientUserId !== destination.id ||
        !transfer.amount.equals(amount) ||
        !isDeepStrictEqual(transfer.externalData, externalData)
      )
        throw new ConflictException('Key already used for another transfer');
      return transfer;
    }
    const transfer = await recordTransferWithin(
      tx,
      source,
      destination,
      amount,
      externalData,
    );
    await tx.transferRequest.create({
      data: { ...request, transactionId: transfer.id },
    });
    return transfer;
  }
}
