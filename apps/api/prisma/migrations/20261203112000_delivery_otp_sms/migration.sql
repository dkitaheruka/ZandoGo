ALTER TABLE "deliveries"
  ADD COLUMN "deliveryOtpHash" TEXT,
  ADD COLUMN "deliveryOtpExpiresAt" TIMESTAMP(3),
  ADD COLUMN "deliveryOtpAttempts" INTEGER NOT NULL DEFAULT 0;
