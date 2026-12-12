ALTER TABLE "PaymentAuthorizationRequest" ADD COLUMN "approvedAuthorizationId" TEXT;
ALTER TABLE "User" ADD CONSTRAINT "User_reservedBalance_check" CHECK ("reservedBalance" >= 0 AND "reservedBalance" <= greatest(balance, 0));
ALTER TABLE "GamePayment" ADD CONSTRAINT "GamePayment_funding_check" CHECK ("fundingMode" IN ('ISSUER', 'FUNDED') AND "reservedAmount" >= 0);
ALTER TABLE "PaymentAuthorization" ADD CONSTRAINT "PaymentAuthorization_limits_check" CHECK ("totalLimit" > 0 AND used >= 0 AND used <= "totalLimit" AND "perPaymentLimit" > 0);
ALTER TABLE "PaymentAuthorizationRequest" ADD CONSTRAINT "PaymentAuthorizationRequest_limits_check" CHECK ("additionalAmount" > 0 AND "perPaymentLimit" > 0 AND "validDays" BETWEEN 1 AND 365);
