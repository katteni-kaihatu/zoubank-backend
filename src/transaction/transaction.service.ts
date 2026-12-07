import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma, User } from '@prisma/client';

export type TransferActor = {
  id: string;
  role: string;
  allowOwnedAccounts: boolean;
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
  ) {
    if (
      !amount.isFinite() ||
      !amount.greaterThan(0) ||
      fromUser.id === toUser.id
    )
      throw new BadRequestException('Invalid transfer');
    return this.prismaService.$transaction(async (tx) => {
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
      if (
        actor &&
        actor.role !== 'ADMIN' &&
        source.id !== actor.id &&
        !(actor.allowOwnedAccounts && source.ownerId === actor.id)
      )
        throw new ForbiddenException('Sender account is not owned');
      if (source.role === 'USER') {
        const debit = await tx.user.updateMany({
          where: { id: source.id, balance: { gte: amount } },
          data: { balance: { decrement: amount } },
        });
        if (debit.count !== 1)
          throw new BadRequestException('口座残高が不足しています');
      }
      await tx.user.update({
        where: { id: destination.id },
        data: { balance: { increment: amount } },
      });
      return tx.transaction.create({
        data: {
          amount,
          senderUserId: source.id,
          recipientUserId: destination.id,
          externalData,
        },
      });
    });
  }
}
