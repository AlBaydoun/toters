-- Wallet credit on group orders, settled per person.
ALTER TABLE "Order" ADD COLUMN "groupShares" JSONB;
ALTER TABLE "GroupParticipant" ADD COLUMN "creditReserved" INTEGER NOT NULL DEFAULT 0;
