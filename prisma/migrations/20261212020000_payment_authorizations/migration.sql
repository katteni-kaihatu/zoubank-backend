-- AlterTable
ALTER TABLE "User" ADD COLUMN     "reservedBalance" DECIMAL(65,30) NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "GamePayment" ADD COLUMN     "authorizationId" TEXT,
ADD COLUMN     "fundingMode" TEXT NOT NULL DEFAULT 'ISSUER',
ADD COLUMN     "reservedAmount" DECIMAL(65,30) NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "PaymentAuthorization" (
    "id" TEXT NOT NULL,
    "applicationId" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "totalLimit" INTEGER NOT NULL,
    "used" INTEGER NOT NULL DEFAULT 0,
    "perPaymentLimit" INTEGER NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PaymentAuthorization_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PaymentAuthorizationRequest" (
    "id" TEXT NOT NULL,
    "applicationId" TEXT NOT NULL,
    "reference" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "authorizationId" TEXT,
    "additionalAmount" INTEGER NOT NULL,
    "perPaymentLimit" INTEGER NOT NULL,
    "validDays" INTEGER NOT NULL,
    "approvedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PaymentAuthorizationRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PaymentAuthorization_applicationId_ownerId_idx" ON "PaymentAuthorization"("applicationId", "ownerId");

-- CreateIndex
CREATE INDEX "PaymentAuthorization_ownerId_idx" ON "PaymentAuthorization"("ownerId");

-- CreateIndex
CREATE UNIQUE INDEX "PaymentAuthorizationRequest_applicationId_reference_key" ON "PaymentAuthorizationRequest"("applicationId", "reference");

