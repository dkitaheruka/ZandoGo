CREATE TABLE "product_price_alerts" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "productId" TEXT NOT NULL,
  "targetPriceUsd" DECIMAL(12,2) NOT NULL,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "notifiedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "product_price_alerts_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "product_price_alerts_userId_productId_key"
  ON "product_price_alerts"("userId", "productId");
CREATE INDEX "product_price_alerts_productId_isActive_targetPriceUsd_idx"
  ON "product_price_alerts"("productId", "isActive", "targetPriceUsd");

ALTER TABLE "product_price_alerts"
  ADD CONSTRAINT "product_price_alerts_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "product_price_alerts"
  ADD CONSTRAINT "product_price_alerts_productId_fkey"
  FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;
