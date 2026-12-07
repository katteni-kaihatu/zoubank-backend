ALTER TABLE "GamePayment" DROP CONSTRAINT "GamePayment_amounts_check";
ALTER TABLE "GamePayment" ADD CONSTRAINT "GamePayment_amounts_check" CHECK (
  "stake" > 0 AND "rewardLimit" >= "stake"
  AND "bonusPercent" IN (0, 5, 25) AND "bonusCount" >= 0
  AND ("bonusPercent" > 0 OR "bonusCount" = 0)
  AND ("payout" IS NULL OR (
    "payout" >= 0
    AND ("bonusPercent" <> 5 OR "payout" = trunc("payout"))
    AND "payout" <= "rewardLimit"::numeric +
      CASE WHEN "bonusPercent" = 5 THEN floor("stake"::numeric / 20)
      ELSE "stake"::numeric * "bonusPercent" / 100 END * "bonusCount"
  ))
);
