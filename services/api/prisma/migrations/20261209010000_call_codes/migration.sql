-- One-time codes for masked customer-courier calls. No phone numbers stored.
CREATE TABLE "CallCode" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "caller" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CallCode_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "CallCode_code_key" ON "CallCode"("code");
CREATE INDEX "CallCode_orderId_caller_idx" ON "CallCode"("orderId", "caller");
CREATE INDEX "CallCode_createdAt_idx" ON "CallCode"("createdAt");
ALTER TABLE "CallCode" ADD CONSTRAINT "CallCode_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;
