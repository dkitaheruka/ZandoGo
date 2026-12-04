CREATE TYPE "PaymentPurpose" AS ENUM ('ORDER', 'DELIVERY_FEE_ADJUSTMENT');

ALTER TABLE "payment_transactions"
  ADD COLUMN "deliveryId" TEXT,
  ADD COLUMN "purpose" "PaymentPurpose" NOT NULL DEFAULT 'ORDER',
  ADD COLUMN "baseAmount" DECIMAL(14,2);

ALTER TABLE "deliveries"
  ADD COLUMN "basePaidFee" DECIMAL(10,2) NOT NULL DEFAULT 0;

WITH physical_suborders AS (
  SELECT
    sub_order."id",
    orders."shippingFee",
    COUNT(*) OVER (PARTITION BY orders."id") AS "count",
    ROW_NUMBER() OVER (PARTITION BY orders."id" ORDER BY sub_order."id") AS "position"
  FROM "order_sub_orders" sub_order
  JOIN "orders" ON "orders"."id" = sub_order."orderId"
  WHERE EXISTS (
    SELECT 1
    FROM "order_items" item
    JOIN "product_variants" variant ON variant."id" = item."productVariantId"
    JOIN "products" product ON product."id" = variant."productId"
    WHERE item."subOrderId" = sub_order."id"
      AND product."productType" <> 'DIGITAL'
  )
), delivery_shares AS (
  SELECT
    delivery."id",
    physical_suborders."shippingFee",
    physical_suborders."count",
    physical_suborders."position"
  FROM "deliveries" delivery
  JOIN physical_suborders ON physical_suborders."id" = delivery."subOrderId"
)
UPDATE "deliveries" delivery
SET "basePaidFee" = CASE
  WHEN delivery_shares."position" = delivery_shares."count"
    THEN delivery_shares."shippingFee" - ROUND(delivery_shares."shippingFee" / delivery_shares."count", 2) * (delivery_shares."count" - 1)
  ELSE ROUND(delivery_shares."shippingFee" / delivery_shares."count", 2)
END
FROM delivery_shares
WHERE delivery."id" = delivery_shares."id";

ALTER TABLE "payment_transactions"
  ADD CONSTRAINT "payment_transactions_deliveryId_fkey"
  FOREIGN KEY ("deliveryId") REFERENCES "deliveries"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;
