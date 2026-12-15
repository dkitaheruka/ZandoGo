ALTER TABLE "vendor_stores"
  ALTER COLUMN "city" DROP DEFAULT,
  ADD COLUMN "province" TEXT,
  ADD COLUMN "country" TEXT;
