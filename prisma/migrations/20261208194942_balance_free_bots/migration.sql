BEGIN;
ALTER TABLE "Transaction"
  ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'TRANSFER',
  ADD COLUMN "issuedAmount" DECIMAL(65,30) NOT NULL DEFAULT 0,
  ADD COLUMN "burnedAmount" DECIMAL(65,30) NOT NULL DEFAULT 0;

UPDATE "Transaction" t SET "kind" = 'REFUND'
FROM "GamePayment" p JOIN "GameApplication" a ON a.id = p."applicationId"
WHERE t."externalData" #>> '{customData,kind}' = '返金'
  AND t."externalData" #>> '{customData,gamePaymentId}' = p.id
  AND p.status = 'REFUNDED' AND t."senderId" = a."walletId"
  AND t."recipientId" = p."payerId" AND t.amount = p.stake;

WITH burned AS (
  INSERT INTO "Transaction" (amount, "senderId", "recipientId", kind, "burnedAmount", "externalData", "createdAt")
  SELECT balance, id, NULL, 'BURN', balance,
    jsonb_build_object('memo', '残高を持たないBOT口座への移行に伴う焼却',
      'customData', jsonb_build_object('reason', 'balance-free-bot-migration')),
    CURRENT_TIMESTAMP
  FROM "User" WHERE role = 'BOT' AND balance > 0
  RETURNING id, "senderId", amount
)
INSERT INTO "BankAdminAction" (id, "actorId", "accountId", kind, "transactionId", details, "createdAt")
SELECT 'balance-free-bot-' || "senderId", 'system:migration', "senderId", 'BURN_BALANCE', id,
  jsonb_build_object('amount', amount::text, 'reason', 'balance-free-bot-migration'), CURRENT_TIMESTAMP
FROM burned;

UPDATE "User" SET balance = 0 WHERE role = 'BOT';
COMMIT;
