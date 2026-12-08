CREATE INDEX "Transaction_senderId_id_idx" ON "Transaction"("senderId", "id");
CREATE INDEX "Transaction_recipientId_id_idx" ON "Transaction"("recipientId", "id");
CREATE INDEX "Transaction_senderId_createdAt_idx" ON "Transaction"("senderId", "createdAt");
CREATE INDEX "Transaction_recipientId_createdAt_idx" ON "Transaction"("recipientId", "createdAt");
