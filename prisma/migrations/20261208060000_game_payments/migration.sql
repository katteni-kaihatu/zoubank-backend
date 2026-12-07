CREATE TABLE "GameApplication" (
  "id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "apiKeyHash" TEXT NOT NULL,
  "walletId" TEXT NOT NULL,
  "returnUrl" TEXT NOT NULL,
  "enabled" BOOLEAN NOT NULL DEFAULT true,
  "maxStake" INTEGER NOT NULL DEFAULT 10000,
  "maxReward" INTEGER NOT NULL DEFAULT 100000,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "GameApplication_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "GameApplication_apiKeyHash_key" ON "GameApplication"("apiKeyHash");
ALTER TABLE "GameApplication" ADD CONSTRAINT "GameApplication_walletId_fkey"
  FOREIGN KEY ("walletId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE TABLE "GamePayment" (
  "id" TEXT NOT NULL,
  "applicationId" TEXT NOT NULL,
  "reference" TEXT NOT NULL,
  "payerAuthId" TEXT NOT NULL,
  "payerId" TEXT,
  "stake" INTEGER NOT NULL,
  "rewardLimit" INTEGER NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "payout" INTEGER,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "GamePayment_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "GamePayment_amounts_check" CHECK ("stake" > 0 AND "rewardLimit" >= "stake" AND ("payout" IS NULL OR ("payout" >= 0 AND "payout" <= "rewardLimit"))),
  CONSTRAINT "GamePayment_status_check" CHECK ("status" IN ('PENDING','PAID','STARTED','SETTLED','REFUNDED','CANCELLED'))
);
CREATE UNIQUE INDEX "GamePayment_applicationId_reference_key" ON "GamePayment"("applicationId", "reference");
CREATE INDEX "GamePayment_payerAuthId_createdAt_idx" ON "GamePayment"("payerAuthId", "createdAt");
ALTER TABLE "GamePayment" ADD CONSTRAINT "GamePayment_applicationId_fkey"
  FOREIGN KEY ("applicationId") REFERENCES "GameApplication"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "GamePayment" ADD CONSTRAINT "GamePayment_payerId_fkey"
  FOREIGN KEY ("payerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
