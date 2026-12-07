BEGIN;

-- Fail before changing anything. Duplicate addresses require an explicit decision,
-- not an automatic reassignment of an existing user's account number.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "User"
    GROUP BY btrim(normalize("branchName", NFC)), normalize("accountNumber", NFKC)
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'Duplicate bank addresses exist. Run scripts/audit-accounts.cjs and resolve them before migration.';
  END IF;
END $$;

ALTER TABLE "User" ADD COLUMN "accountName" TEXT;
ALTER TABLE "User" ADD COLUMN "ownerId" TEXT;
ALTER TABLE "User" ADD COLUMN "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
UPDATE "User" SET
  "accountName" = COALESCE(NULLIF("displayName", ''), NULLIF("resoniteUserId", ''), '口座 ' || "accountNumber"),
  "branchName" = btrim(normalize("branchName", NFC)),
  "accountNumber" = normalize("accountNumber", NFKC);

CREATE UNIQUE INDEX "User_branchName_accountNumber_key" ON "User"("branchName", "accountNumber");
CREATE INDEX "User_ownerId_idx" ON "User"("ownerId");
ALTER TABLE "User" ADD CONSTRAINT "User_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "User" ADD CONSTRAINT "User_owner_is_distinct" CHECK ("ownerId" IS NULL OR "ownerId" <> "id");
ALTER TABLE "User" ADD CONSTRAINT "User_child_has_no_auth_identity" CHECK ("ownerId" IS NULL OR ("authUserId" IS NULL AND "resoniteUserId" IS NULL));

COMMIT;
