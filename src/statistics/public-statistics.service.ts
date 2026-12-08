import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { amount, decimal, tokyoDate } from '../user/account-activity';

const DAY = 86400000;
const LEDGER_MIGRATION = '20261208194942_balance_free_bots';
type DayRow = {
  date: string;
  transactionCount: number;
  transactionAmount: string;
  issuedAmount: string;
  burnedAmount: string;
};
export type PublicStatisticsDay = {
  date: string;
  circulatingAmount: string | null;
  accountCount: number | null;
  openedAccountCount: number | null;
  transactionCount: number;
  transactionAmount: string;
  issuedAmount: string | null;
  burnedAmount: string | null;
};
export type PublicStatistics = {
  asOf: string;
  startDate: string;
  endDate: string;
  ledgerStartDate: string | null;
  accountHistoryStartDate: string | null;
  totals: Omit<PublicStatisticsDay, 'date' | 'openedAccountCount'>;
  days: PublicStatisticsDay[];
};

@Injectable()
export class PublicStatisticsService {
  private readonly cache = new Map<
    string,
    { cutoff: string; expires: number; value: Promise<PublicStatistics> }
  >();

  constructor(private readonly db: PrismaService) {}

  statistics(query: Record<string, unknown>): Promise<PublicStatistics> {
    const period = query.period ?? '30';
    if (
      Object.keys(query).some((key) => key !== 'period') ||
      typeof period !== 'string' ||
      !['30', '90', '365', 'all'].includes(period)
    )
      throw new BadRequestException('Invalid period');
    const now = new Date();
    const cutoff = new Date(tokyoDate(now) + 'T00:00:00+09:00');
    const key = cutoff.toISOString();
    const cached = this.cache.get(period);
    if (cached?.cutoff === key && cached.expires > now.getTime())
      return cached.value;
    const value = this.aggregate(period, cutoff);
    const entry = { cutoff: key, expires: now.getTime() + 300000, value };
    this.cache.set(period, entry);
    void value.catch(() => {
      if (this.cache.get(period) === entry) this.cache.delete(period);
    });
    return value;
  }

  private async aggregate(
    period: string,
    cutoff: Date,
  ): Promise<PublicStatistics> {
    return this.db.$transaction(
      async (tx) => {
        const endDate = tokyoDate(new Date(cutoff.getTime() - DAY));
        const [{ first }] = await tx.$queryRaw<
          { first: Date | null }[]
        >(Prisma.sql`
          SELECT min(day) AS first FROM (
            SELECT min("createdAt") AS day FROM "User" WHERE "createdAt" < ${cutoff}
            UNION ALL
            SELECT min("createdAt") AS day FROM "Transaction" WHERE "createdAt" < ${cutoff}
          ) dates`);
        const startDate =
          period === 'all'
            ? first
              ? tokyoDate(first)
              : endDate
            : tokyoDate(new Date(cutoff.getTime() - Number(period) * DAY));
        const start = new Date(startDate + 'T00:00:00+09:00');
        const [migration] = await tx.$queryRaw<
          { finished: Date | null; accountsFinished: Date | null }[]
        >(Prisma.sql`
          SELECT min(finished_at) FILTER (WHERE migration_name = ${LEDGER_MIGRATION}) AS finished,
            min(finished_at) FILTER (WHERE migration_name = '20261208031000_multiple_accounts') AS "accountsFinished"
          FROM _prisma_migrations WHERE rolled_back_at IS NULL`);
        const accountHistoryStartDate = migration?.accountsFinished
          ? tokyoDate(migration.accountsFinished)
          : null;
        let ledgerStartDate: string | null = null;
        if (migration?.finished) {
          const day = new Date(
            tokyoDate(migration.finished) + 'T00:00:00+09:00',
          );
          ledgerStartDate = tokyoDate(
            new Date(
              day.getTime() +
                (day.getTime() < migration.finished.getTime() ? DAY : 0),
            ),
          );
        }
        const rows = await tx.$queryRaw<DayRow[]>(Prisma.sql`
          SELECT ("createdAt" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Tokyo')::date::text AS date,
            (count(*) FILTER (WHERE kind <> 'BURN'))::int AS "transactionCount",
            coalesce(sum(amount) FILTER (WHERE kind <> 'BURN'), 0)::text AS "transactionAmount",
            coalesce(sum("issuedAmount"), 0)::text AS "issuedAmount",
            coalesce(sum("burnedAmount"), 0)::text AS "burnedAmount"
          FROM "Transaction" WHERE "createdAt" >= ${start} AND "createdAt" < ${cutoff}
          GROUP BY 1 ORDER BY 1`);
        const opened = await tx.$queryRaw<
          { date: string; count: number }[]
        >(Prisma.sql`
          SELECT ("createdAt" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Tokyo')::date::text AS date,
            count(*)::int AS count FROM "User"
          WHERE role = 'USER' AND "createdAt" >= ${start} AND "createdAt" < ${cutoff}
          GROUP BY 1 ORDER BY 1`);
        const accountCount = await tx.user.count({
          where: { role: 'USER', createdAt: { lt: cutoff } },
        });
        let circulatingAmount: string | null = null;
        if (migration?.finished && migration.finished <= cutoff) {
          // Today's issuance/burn has already changed balances, but must not leak
          // into the public snapshot. Ordinary transfers conserve total balances.
          const [{ supply }] = await tx.$queryRaw<
            { supply: string }[]
          >(Prisma.sql`
            SELECT (
              coalesce((SELECT sum(balance) FROM "User"), 0)
              - coalesce((SELECT sum("issuedAmount" - "burnedAmount") FROM "Transaction"
                  WHERE "createdAt" >= ${cutoff}), 0)
            )::text AS supply`);
          circulatingAmount = decimal(amount(supply));
        }
        const byDate = new Map(rows.map((row) => [row.date, row]));
        const openedByDate = new Map(
          opened.map((row) => [row.date, row.count]),
        );
        let accounts =
          accountCount - opened.reduce((sum, row) => sum + row.count, 0);
        let transactionCount = 0;
        let transactionAmount = 0n;
        let issuedAmount = 0n;
        let burnedAmount = 0n;
        let hasLedger = false;
        const days: PublicStatisticsDay[] = [];
        for (let time = start.getTime(); time < cutoff.getTime(); time += DAY) {
          const date = tokyoDate(new Date(time));
          const row = byDate.get(date);
          const count = openedByDate.get(date) ?? 0;
          const known = ledgerStartDate !== null && date >= ledgerStartDate;
          accounts += count;
          transactionCount += row?.transactionCount ?? 0;
          transactionAmount += row ? amount(row.transactionAmount) : 0n;
          if (known) {
            hasLedger = true;
            issuedAmount += row ? amount(row.issuedAmount) : 0n;
            burnedAmount += row ? amount(row.burnedAmount) : 0n;
          }
          days.push({
            date,
            accountCount:
              accountHistoryStartDate && date >= accountHistoryStartDate
                ? accounts
                : null,
            openedAccountCount:
              accountHistoryStartDate && date > accountHistoryStartDate
                ? count
                : null,
            circulatingAmount: null,
            transactionCount: row?.transactionCount ?? 0,
            transactionAmount: row
              ? decimal(amount(row.transactionAmount))
              : '0',
            issuedAmount: known
              ? row
                ? decimal(amount(row.issuedAmount))
                : '0'
              : null,
            burnedAmount: known
              ? row
                ? decimal(amount(row.burnedAmount))
                : '0'
              : null,
          });
        }
        let supply =
          circulatingAmount === null ? null : amount(circulatingAmount);
        for (let i = days.length - 1; i >= 0; i--) {
          const day = days[i];
          if (
            supply !== null &&
            day.issuedAmount !== null &&
            day.burnedAmount !== null
          ) {
            day.circulatingAmount = decimal(supply);
            supply -= amount(day.issuedAmount) - amount(day.burnedAmount);
          }
        }
        return {
          asOf: cutoff.toISOString(),
          startDate,
          endDate,
          ledgerStartDate,
          accountHistoryStartDate,
          totals: {
            circulatingAmount,
            accountCount:
              migration?.accountsFinished &&
              migration.accountsFinished <= cutoff
                ? accountCount
                : null,
            transactionCount,
            transactionAmount: decimal(transactionAmount),
            issuedAmount: hasLedger ? decimal(issuedAmount) : null,
            burnedAmount: hasLedger ? decimal(burnedAmount) : null,
          },
          days,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }
}
