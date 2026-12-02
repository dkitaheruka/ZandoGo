ALTER TABLE "orders"
  ADD COLUMN "vendorMayChooseAgent" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "product_stock_movements" (
    "id" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "variantId" TEXT NOT NULL,
    "actorUserId" TEXT,
    "movementType" TEXT NOT NULL,
    "quantityDelta" INTEGER NOT NULL,
    "quantityBefore" INTEGER NOT NULL,
    "quantityAfter" INTEGER NOT NULL,
    "referenceId" TEXT,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "product_stock_movements_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "product_stock_movements_productId_createdAt_idx"
  ON "product_stock_movements"("productId", "createdAt");
CREATE INDEX "product_stock_movements_variantId_createdAt_idx"
  ON "product_stock_movements"("variantId", "createdAt");

INSERT INTO "product_stock_movements"
  ("id", "productId", "variantId", "movementType", "quantityDelta", "quantityBefore", "quantityAfter", "note")
SELECT
  gen_random_uuid()::text,
  "productId",
  "id",
  'OPENING_BALANCE',
  "stockQty",
  0,
  "stockQty",
  'Solde initial à la mise en place de l’historique'
FROM "product_variants";
