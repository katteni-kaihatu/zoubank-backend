import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Prisma, User } from '@prisma/client';

/** Callers authenticate the action and hold both account rows locked. */
export async function recordTransferWithin(
  tx: Prisma.TransactionClient,
  source: User,
  destination: User,
  amount: Prisma.Decimal,
  externalData: Prisma.InputJsonValue,
  options: { kind?: 'TRANSFER' | 'REFUND'; issue?: boolean } = {},
) {
  if (
    !amount.isFinite() ||
    !amount.greaterThan(0) ||
    source.id === destination.id
  )
    throw new BadRequestException('Invalid transfer');
  const issue =
    options.issue || source.role === 'BOT' || source.role === 'ADMIN';
  const burn = destination.role === 'BOT';
  if (!issue) {
    const required = amount.add(source.reservedBalance ?? 0);
    const debit = await tx.user.updateMany({
      where: { id: source.id, balance: { gte: required } },
      data: { balance: { decrement: amount } },
    });
    if (debit.count !== 1)
      throw new BadRequestException('口座残高が不足しています');
  }
  if (!burn) {
    await tx.user.update({
      where: { id: destination.id },
      data: { balance: { increment: amount } },
    });
  }
  return tx.transaction.create({
    data: {
      amount,
      senderUserId: source.id,
      recipientUserId: destination.id,
      kind: options.kind ?? 'TRANSFER',
      issuedAmount: issue ? amount : 0,
      burnedAmount: burn ? amount : 0,
      externalData,
    },
  });
}

/** Used only during an administrator-approved conversion; caller owns the transaction. */
export async function burnBalanceWithin(
  tx: Prisma.TransactionClient,
  accountId: string,
  externalData: Prisma.InputJsonValue,
) {
  await tx.$queryRaw`SELECT id FROM "User" WHERE id=${accountId} FOR UPDATE`;
  const account = await tx.user.findUnique({ where: { id: accountId } });
  if (!account) throw new NotFoundException('Account not found');
  if (account.reservedBalance.greaterThan(0))
    throw new BadRequestException('進行中の支払いがある口座は変更できません');
  if (!account.balance.greaterThan(0)) return null;
  const entry = await tx.transaction.create({
    data: {
      amount: account.balance,
      burnedAmount: account.balance,
      kind: 'BURN',
      senderUserId: account.id,
      externalData,
    },
  });
  await tx.user.update({ where: { id: account.id }, data: { balance: 0 } });
  return entry;
}
