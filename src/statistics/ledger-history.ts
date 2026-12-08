import { Prisma } from '@prisma/client';

/**
 * Internal-only projections; never return transaction or account rows publicly.
 * Old ordinary BOT/ADMIN sends issued currency; BOT receipts still held balances.
 * Old game entries/refunds instead debited balances, so match the stored payment
 * before interpreting client-supplied metadata. Explicit ledger effects win.
 * The next audited role transition identifies the role before that transition.
 */
export function ledgerHistoryCte() {
  return Prisma.sql`
    historical_roles AS (
      SELECT t.id, t.amount, t.kind, t."createdAt", t."senderId", t."recipientId",
        t."issuedAmount", t."burnedAmount",
        coalesce((payment.id IS NOT NULL AND t.amount = payment.stake AND (
          (t."externalData" #>> '{customData,kind}' = '返金'
            AND payment.status = 'REFUNDED' AND application."walletId" = t."senderId" AND payment."payerId" = t."recipientId")
          OR (t."externalData" #>> '{customData,kind}' = '参加費'
            AND application."walletId" = t."recipientId" AND payment."payerId" = t."senderId")
        )), false) AS game_debit,
        COALESCE(CASE transition.kind
          WHEN 'APPROVE_BOT' THEN 'USER' WHEN 'DEMOTE_BOT' THEN 'BOT' END,
          sender.role::text) AS sender_role
      FROM "Transaction" t
      LEFT JOIN "User" sender ON sender.id = t."senderId"
      LEFT JOIN "GamePayment" payment ON payment.id = t."externalData" #>> '{customData,gamePaymentId}'
      LEFT JOIN "GameApplication" application ON application.id = payment."applicationId"
      LEFT JOIN LATERAL (
        SELECT kind FROM "BankAdminAction" action
        WHERE action."accountId" = t."senderId"
          AND action.kind IN ('APPROVE_BOT', 'DEMOTE_BOT')
          AND action."createdAt" > t."createdAt"
        ORDER BY action."createdAt", action.id LIMIT 1
      ) transition ON true
    ), legacy_effects AS (
      SELECT *,
        CASE WHEN "issuedAmount" = 0 AND "burnedAmount" = 0
          AND sender_role IN ('BOT', 'ADMIN')
          AND NOT game_debit
          THEN amount ELSE 0 END AS legacy_delta,
        CASE WHEN "issuedAmount" <> 0 OR "burnedAmount" <> 0 OR amount = 0 THEN false
          ELSE sender_role IS NULL OR "recipientId" IS NULL OR kind = 'BURN'
          END AS unclassified
      FROM historical_roles
    ), ledger_history AS (
      SELECT id, amount, kind, "createdAt", "senderId", "recipientId", unclassified,
        "issuedAmount" + greatest(legacy_delta, 0) AS issued,
        "burnedAmount" + greatest(-legacy_delta, 0) AS burned,
        "issuedAmount" - "burnedAmount" + legacy_delta AS delta,
        -amount + "issuedAmount" + legacy_delta AS sender_change,
        amount - "burnedAmount" AS recipient_change
      FROM legacy_effects
    )`;
}

/** Read-only consistency check before enabling reconstructed historical figures. */
export async function reconcileLedgerHistory(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
) {
  const [result] = await db.$queryRaw<
    {
      accounts: number;
      mismatches: number;
      unknown: number;
      maximumDifference: string;
      reconstructedSupply: string;
      currentSupply: string;
    }[]
  >(Prisma.sql`
    WITH ${ledgerHistoryCte()}, changes AS (
      SELECT "senderId" AS id, sender_change AS change
      FROM ledger_history
      UNION ALL
      SELECT "recipientId", recipient_change FROM ledger_history WHERE "recipientId" IS NOT NULL
    ), expected AS (SELECT id, sum(change) AS balance FROM changes GROUP BY id)
    SELECT count(*)::int AS accounts,
      (count(*) FILTER (WHERE actual.balance <> coalesce(expected.balance, 0)))::int AS mismatches,
      coalesce(max(abs(actual.balance - coalesce(expected.balance, 0))),0)::text AS "maximumDifference",
      coalesce(sum(actual.balance),0)::text AS "currentSupply",
      (SELECT coalesce(sum(delta),0)::text FROM ledger_history) AS "reconstructedSupply",
      (SELECT count(*)::int FROM ledger_history WHERE unclassified) AS unknown
    FROM "User" actual LEFT JOIN expected ON expected.id = actual.id`);
  return result;
}
