import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { UserService } from './user.service';
import {
  activityBuckets,
  activityPeriod,
  amount,
  decimal,
  tokyoDate,
  transactionPage,
} from './account-activity';

const party = {
  id: true,
  accountName: true,
  displayName: true,
  branchName: true,
  accountNumber: true,
  resoniteUserId: true,
} as const;
type Totals = {
  incoming: string;
  outgoing: string;
  delta: string;
  refunded: string;
  burned: string;
  paid: string;
  paidCount: number;
  count: number;
};

@Injectable()
export class AccountActivityService {
  constructor(
    private readonly db: PrismaService,
    private readonly users: UserService,
  ) {}

  async transactions(
    actorId: string,
    accountId: string,
    query: Record<string, unknown>,
  ) {
    const { direction, limit, cursor } = transactionPage(query);
    const account = await this.users.getOwnedAccount(actorId, accountId, false);
    const entries = await this.db.transaction.findMany({
      where: {
        ...(direction === 'incoming'
          ? { recipientUserId: account.id }
          : direction === 'outgoing'
            ? { senderUserId: account.id }
            : {
                OR: [
                  { senderUserId: account.id },
                  { recipientUserId: account.id },
                ],
              }),
        ...(cursor === undefined ? {} : { id: { lt: cursor } }),
      },
      orderBy: { id: 'desc' },
      take: limit + 1,
      select: {
        id: true,
        amount: true,
        kind: true,
        issuedAmount: true,
        burnedAmount: true,
        createdAt: true,
        senderUserId: true,
        recipientUserId: true,
        externalData: true,
        sender: { select: party },
        recipient: { select: party },
      },
    });
    return {
      transactions: entries.slice(0, limit).map((row) => ({
        ...row,
        amount: row.amount.toFixed(),
        issuedAmount: row.issuedAmount.toFixed(),
        burnedAmount: row.burnedAmount.toFixed(),
      })),
      nextCursor: entries.length > limit ? entries[limit - 1].id : null,
    };
  }

  async activity(
    actorId: string,
    accountId: string,
    query: Record<string, unknown>,
  ) {
    const period = activityPeriod(query);
    const owned = await this.users.getOwnedAccount(actorId, accountId, false);
    return this.db.$transaction(
      async (tx) => {
        const account = await tx.user.findUniqueOrThrow({
          where: { id: owned.id },
        });
        // Read the clock after opening the snapshot, so a concurrent committed transfer
        // cannot be included in the balance but excluded from the matching ledger.
        const now = new Date();
        const end = tokyoDate(now);
        let start: string;
        if (period === 'all') {
          const [first] = await tx.$queryRaw<
            { first: Date | null }[]
          >(Prisma.sql`
          SELECT min("createdAt") AS first FROM "Transaction"
          WHERE "senderId" = ${account.id} OR "recipientId" = ${account.id}`);
          start = tokyoDate(
            new Date(
              Math.min(
                account.createdAt.getTime(),
                first.first?.getTime() ?? now.getTime(),
                now.getTime(),
              ),
            ),
          );
        } else if (period === 'month') {
          start = end.slice(0, 7) + '-01';
        } else {
          start = new Date(
            Date.parse(end + 'T00:00:00Z') - (Number(period) - 1) * 86400000,
          )
            .toISOString()
            .slice(0, 10);
        }
        const { granularity, step, firstMonth, buckets } = activityBuckets(
          start,
          end,
        );
        const bot = account.role === 'BOT';
        const entries = Prisma.sql`
        SELECT *, ("createdAt" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Tokyo')::date AS day,
          CASE WHEN "recipientId" = ${account.id} THEN "amount" - "burnedAmount" ELSE 0 END
          - CASE WHEN "senderId" = ${account.id} THEN "amount" - "issuedAmount" ELSE 0 END AS delta,
          CASE WHEN "recipientId" = ${account.id} THEN
            CASE WHEN ${bot} THEN amount ELSE amount - "burnedAmount" END ELSE 0 END AS incoming,
          CASE WHEN "senderId" = ${account.id} THEN
            CASE WHEN ${bot} THEN CASE WHEN kind = 'BURN' THEN 0 ELSE amount END
              ELSE amount - "issuedAmount" END ELSE 0 END AS outgoing,
          CASE WHEN "senderId" = ${account.id} AND kind = 'REFUND' THEN amount ELSE 0 END AS refunded,
          CASE WHEN "senderId" = ${account.id} AND kind NOT IN ('REFUND', 'BURN') THEN amount ELSE 0 END AS paid,
          CASE WHEN "senderId" = ${account.id} AND kind NOT IN ('REFUND', 'BURN') THEN 1 ELSE 0 END AS "paidCount",
          CASE WHEN "senderId" = ${account.id} THEN "recipientId" ELSE "senderId" END AS peer
        FROM "Transaction"
        WHERE ("senderId" = ${account.id} OR "recipientId" = ${account.id})
          AND "createdAt" >= ${new Date(start + 'T00:00:00+09:00')}
          AND "createdAt" <= ${now}`;
        const bucketIndex =
          granularity === 'month'
            ? Prisma.sql`floor((extract(year FROM day) * 12 + extract(month FROM day) - 1 - ${firstMonth}) / ${step})::int`
            : Prisma.sql`floor((day - ${start}::date)::numeric / ${step})::int`;
        const sums = Prisma.sql`coalesce(sum(incoming), 0)::text AS incoming,
        coalesce(sum(outgoing), 0)::text AS outgoing, coalesce(sum(delta), 0)::text AS delta,
        coalesce(sum(refunded), 0)::text AS refunded, coalesce(sum("burnedAmount"), 0)::text AS burned,
        coalesce(sum(paid), 0)::text AS paid, coalesce(sum("paidCount"), 0)::int AS "paidCount", count(*)::int AS count`;
        const rows = await tx.$queryRaw<
          (Totals & { bucket: number })[]
        >(Prisma.sql`
        WITH entries AS (${entries}) SELECT ${bucketIndex} AS bucket, ${sums}
        FROM entries GROUP BY bucket ORDER BY bucket`);
        const peers = await tx.$queryRaw<
          (Totals & { id: string })[]
        >(Prisma.sql`
        WITH entries AS (${entries}) SELECT peer AS id, ${sums} FROM entries
        WHERE peer IS NOT NULL AND peer <> ${account.id}
        GROUP BY peer ORDER BY count DESC, peer ASC LIMIT 4`);
        const accounts = await tx.user.findMany({
          where: { id: { in: peers.map((p) => p.id) } },
          select: party,
        });
        const total = rows.reduce(
          (sum, row) => ({
            incoming: sum.incoming + amount(row.incoming),
            outgoing: sum.outgoing + amount(row.outgoing),
            delta: sum.delta + amount(row.delta),
            refunded: sum.refunded + amount(row.refunded),
            burned: sum.burned + amount(row.burned),
            paid: sum.paid + amount(row.paid),
            paidCount: sum.paidCount + row.paidCount,
            count: sum.count + row.count,
          }),
          {
            incoming: 0n,
            outgoing: 0n,
            delta: 0n,
            refunded: 0n,
            burned: 0n,
            paid: 0n,
            paidCount: 0,
            count: 0,
          },
        );
        const closing = amount(account.balance.toFixed());
        const opening = closing - total.delta;
        let balance = opening;
        const byIndex = new Map(rows.map((row) => [row.bucket, row]));
        return {
          asOf: now.toISOString(),
          startDate: start,
          endDate: end,
          granularity,
          step,
          buckets: buckets.map((bucket, index) => {
            const row = byIndex.get(index);
            balance += row ? amount(row.delta) : 0n;
            return {
              ...bucket,
              balance: decimal(balance),
              incoming: decimal(row ? amount(row.incoming) : 0n),
              outgoing: decimal(row ? amount(row.outgoing) : 0n),
              count: row?.count ?? 0,
            };
          }),
          openingBalance: decimal(opening),
          closingBalance: decimal(closing),
          incoming: decimal(total.incoming),
          outgoing: decimal(total.outgoing),
          net: decimal(total.incoming - total.outgoing),
          refunded: decimal(total.refunded),
          count: total.count,
          burned: decimal(total.burned),
          paid: decimal(total.paid),
          paidCount: total.paidCount,
          peers: peers.map((peer) => ({
            id: peer.id,
            account: accounts.find((a) => a.id === peer.id) ?? null,
            count: peer.count,
            incoming: decimal(amount(peer.incoming)),
            outgoing: decimal(amount(peer.outgoing)),
          })),
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }
}
