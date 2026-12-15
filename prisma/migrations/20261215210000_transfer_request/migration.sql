CREATE TABLE "TransferRequest" (
  "senderId" TEXT NOT NULL,
  "key" VARCHAR(128) NOT NULL,
  "transactionId" INTEGER NOT NULL,
  CONSTRAINT "TransferRequest_pkey" PRIMARY KEY ("senderId", "key"),
  CONSTRAINT "TransferRequest_transactionId_fkey" FOREIGN KEY ("transactionId")
    REFERENCES "Transaction"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "TransferRequest_transactionId_key" ON "TransferRequest"("transactionId");
