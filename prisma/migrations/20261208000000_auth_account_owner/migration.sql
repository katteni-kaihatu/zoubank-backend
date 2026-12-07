ALTER TABLE "User" ALTER COLUMN "resoniteUserId" DROP NOT NULL;
ALTER TABLE "User" ADD COLUMN "authUserId" TEXT;
ALTER TABLE "User" ADD COLUMN "displayName" TEXT;
CREATE UNIQUE INDEX "User_authUserId_key" ON "User"("authUserId");
