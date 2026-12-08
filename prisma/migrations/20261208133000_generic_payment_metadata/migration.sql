-- Existing applications must keep their existing callback query parameter.
ALTER TABLE "GameApplication" ADD COLUMN "referenceParameter" VARCHAR(32) NOT NULL DEFAULT 'challenge';
ALTER TABLE "GameApplication" ALTER COLUMN "referenceParameter" SET DEFAULT 'reference';
ALTER TABLE "GameApplication" ADD CONSTRAINT "GameApplication_referenceParameter_check"
  CHECK ("referenceParameter" ~ '^[A-Za-z][A-Za-z0-9_-]{0,31}$');
ALTER TABLE "GamePayment" ADD COLUMN "title" VARCHAR(120);
ALTER TABLE "GamePayment" ADD COLUMN "description" VARCHAR(2000);
