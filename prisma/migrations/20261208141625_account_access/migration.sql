CREATE TABLE "AccountApiKey" (
  "id" TEXT NOT NULL,
  "accountId" TEXT NOT NULL,
  "name" VARCHAR(80) NOT NULL,
  "tokenHash" CHAR(64) NOT NULL,
  "prefix" VARCHAR(16) NOT NULL,
  "scopes" TEXT[] NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3),
  "revokedAt" TIMESTAMP(3),
  "lastUsedAt" TIMESTAMP(3),
  CONSTRAINT "AccountApiKey_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "AccountApiKey_scopes_check" CHECK (cardinality("scopes") > 0 AND "scopes" <@ ARRAY['account:read', 'transfer:write']::TEXT[]),
  CONSTRAINT "AccountApiKey_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "AccountApiKey_tokenHash_key" ON "AccountApiKey"("tokenHash");
CREATE INDEX "AccountApiKey_accountId_createdAt_idx" ON "AccountApiKey"("accountId", "createdAt");
CREATE TABLE "BotRoleRequest" (
  "id" TEXT NOT NULL,
  "accountId" TEXT NOT NULL,
  "requestedById" TEXT NOT NULL,
  "reason" VARCHAR(1000) NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "reviewedAt" TIMESTAMP(3),
  "reviewedById" TEXT,
  "reviewNote" VARCHAR(1000),
  CONSTRAINT "BotRoleRequest_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "BotRoleRequest_status_check" CHECK ("status" IN ('PENDING','APPROVED','REJECTED')),
  CONSTRAINT "BotRoleRequest_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "BotRoleRequest_accountId_createdAt_idx" ON "BotRoleRequest"("accountId", "createdAt");
CREATE INDEX "BotRoleRequest_status_createdAt_idx" ON "BotRoleRequest"("status", "createdAt");
CREATE UNIQUE INDEX "BotRoleRequest_one_pending" ON "BotRoleRequest"("accountId") WHERE "status" = 'PENDING';
CREATE TABLE "BankAdminAction" (
  "id" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "accountId" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "requestId" TEXT,
  "transactionId" INTEGER,
  "details" JSONB NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "BankAdminAction_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "BankAdminAction_requestId_key" ON "BankAdminAction"("requestId");
CREATE INDEX "BankAdminAction_createdAt_idx" ON "BankAdminAction"("createdAt");
