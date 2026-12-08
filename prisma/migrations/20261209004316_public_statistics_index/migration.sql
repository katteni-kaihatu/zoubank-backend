-- Public statistics filters whole-bank activity by date, without a sender filter.
CREATE INDEX "Transaction_createdAt_idx" ON "Transaction"("createdAt");
