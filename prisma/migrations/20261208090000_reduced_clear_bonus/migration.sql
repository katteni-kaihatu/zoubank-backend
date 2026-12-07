ALTER TABLE "GamePayment" DROP CONSTRAINT "GamePayment_amounts_check";
ALTER TABLE "GamePayment" ADD CONSTRAINT "GamePayment_amounts_check" CHECK (
  "stake" > 0 AND "rewardLimit" >= "stake"
  AND "bonusPercent" IN (0, 1, 5, 25) AND "bonusCount" >= 0
  AND ("bonusPercent" > 0 OR "bonusCount" = 0)
  AND ("payout" IS NULL OR (
    "payout" >= 0
    AND ("bonusPercent" NOT IN (1, 5) OR "payout" = trunc("payout"))
    AND "payout" <= "rewardLimit"::numeric +
      CASE WHEN "bonusPercent" IN (1, 5) THEN floor("stake"::numeric * "bonusPercent" / 100)
      ELSE "stake"::numeric * "bonusPercent" / 100 END * "bonusCount"
  ))
);
