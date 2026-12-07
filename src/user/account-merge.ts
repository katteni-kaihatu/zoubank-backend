import { ConflictException } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { randomInt } from 'node:crypto';
import { initialAccountName } from './account-fields';

export type AuthIdentity = {
  id: string;
  aliases: string[];
  resoniteUserId: string | null;
  displayName: string | null;
};

/** Only Auth-signed, verified account aliases may reach this function. */
export async function mergeAuthWallets(
  prisma: PrismaClient,
  identity: AuthIdentity,
  create: boolean,
) {
  const authIds = [...new Set([identity.id, ...identity.aliases])];
  for (let attempt = 0; ; attempt++) {
    try {
      return await prisma.$transaction(
        async (tx) => {
          const aliases = await tx.userAlias.findMany({
            where: { key: { in: authIds.map((id) => `auth:${id}`) } },
          });
          const accounts = await tx.user.findMany({
            where: {
              OR: [
                { authUserId: { in: authIds } },
                { id: { in: aliases.map((alias) => alias.userId) } },
                ...(identity.resoniteUserId
                  ? [{ resoniteUserId: identity.resoniteUserId }]
                  : []),
              ],
            },
          });
          if (accounts.length) {
            await tx.$queryRaw(
              Prisma.sql`SELECT id FROM "User" WHERE id IN (${Prisma.join(accounts.map((account) => account.id))}) ORDER BY id FOR UPDATE`,
            );
          }
          const current = await tx.user.findMany({
            where: { id: { in: accounts.map((account) => account.id) } },
          });
          if (
            current.some(
              (account) =>
                account.authUserId &&
                !authIds.includes(account.authUserId) &&
                !aliases.some((alias) => alias.userId === account.id),
            )
          ) {
            throw new ConflictException(
              'This wallet is already linked to another Auth account',
            );
          }
          const funded = current.filter((account) => !account.balance.isZero());
          const resoniteIds = new Set(
            [
              ...current.map((account) => account.resoniteUserId),
              identity.resoniteUserId,
            ].filter(Boolean),
          );
          if (
            funded.length > 1 ||
            resoniteIds.size > 1 ||
            (current.length > 1 &&
              current.some((account) => account.role !== 'USER'))
          ) {
            throw new ConflictException(
              'Account reconciliation requires review; no funds were moved',
            );
          }
          let target =
            funded[0] ??
            current.find(
              (account) =>
                account.resoniteUserId === identity.resoniteUserId &&
                identity.resoniteUserId,
            ) ??
            current.find((account) => account.authUserId === identity.id) ??
            current[0];
          if (!target) {
            if (!create) return null;
            target = await tx.user.create({
              data: {
                authUserId: identity.id,
                resoniteUserId: identity.resoniteUserId,
                displayName: identity.displayName,
                accountName: initialAccountName(identity.displayName),
                accountNumber: randomInt(1000000, 10000000).toString(),
                branchName: '本店',
                role: 'USER',
                balance: 0,
              },
            });
          }
          const oldAuthIds = current
            .map((account) => account.authUserId)
            .filter((id): id is string => id != null);
          for (const source of current.filter(
            (account) => account.id !== target.id,
          )) {
            if (!source.balance.isZero())
              throw new ConflictException(
                'Only zero-balance duplicates may be removed',
              );
            await tx.transaction.updateMany({
              where: { senderUserId: source.id },
              data: { senderUserId: target.id },
            });
            await tx.transaction.updateMany({
              where: { recipientUserId: source.id },
              data: { recipientUserId: target.id },
            });
            await tx.userAlias.updateMany({
              where: { userId: source.id },
              data: { userId: target.id },
            });
            await tx.gamePayment.updateMany({
              where: { payerId: source.id },
              data: { payerId: target.id },
            });
            await tx.userAlias.upsert({
              where: { key: `wallet:${source.id}` },
              create: { key: `wallet:${source.id}`, userId: target.id },
              update: { userId: target.id },
            });
            // Intentional extra accounts are not duplicate wallets. Keep all of them.
            await tx.user.updateMany({
              where: { ownerId: source.id },
              data: { ownerId: target.id },
            });
            await tx.user.delete({ where: { id: source.id } });
          }
          // An old signed token must not overwrite the canonical identity after a merge.
          const canonicalId =
            identity.aliases.length ||
            !aliases.some((alias) => alias.key === `auth:${identity.id}`)
              ? identity.id
              : target.authUserId ?? identity.id;
          target = await tx.user.update({
            where: { id: target.id },
            data: {
              authUserId: canonicalId,
              resoniteUserId: [...resoniteIds][0] ?? null,
              displayName: identity.displayName ?? target.displayName,
            },
          });
          for (const id of new Set([...authIds, ...oldAuthIds])) {
            await tx.userAlias.upsert({
              where: { key: `auth:${id}` },
              create: { key: `auth:${id}`, userId: target.id },
              update: { userId: target.id },
            });
          }
          return target;
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      );
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        (error.code === 'P2034' || error.code === 'P2002') &&
        attempt < 4
      )
        continue;
      throw error;
    }
  }
}
