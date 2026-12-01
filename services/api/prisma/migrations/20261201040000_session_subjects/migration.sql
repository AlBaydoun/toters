-- Refresh tokens for every kind of account, not only customers.
-- Existing rows are all customer sessions: backfill before tightening.
ALTER TABLE "RefreshToken" ADD COLUMN "subjectId" TEXT;
ALTER TABLE "RefreshToken" ADD COLUMN "actor" TEXT;
ALTER TABLE "RefreshToken" ADD COLUMN "merchantId" TEXT;
ALTER TABLE "RefreshToken" ADD COLUMN "courierId" TEXT;
UPDATE "RefreshToken" SET "subjectId" = "userId", "actor" = 'CUSTOMER';
ALTER TABLE "RefreshToken" ALTER COLUMN "subjectId" SET NOT NULL;
ALTER TABLE "RefreshToken" ALTER COLUMN "actor" SET NOT NULL;
ALTER TABLE "RefreshToken" ALTER COLUMN "userId" DROP NOT NULL;
CREATE INDEX "RefreshToken_subjectId_idx" ON "RefreshToken"("subjectId");
