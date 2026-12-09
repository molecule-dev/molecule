CREATE TABLE IF NOT EXISTS "inventory_stock" (
  "id" UUID PRIMARY KEY NOT NULL DEFAULT gen_random_uuid(),
  "productId" TEXT NOT NULL,
  "variantId" TEXT,
  "total" INTEGER NOT NULL DEFAULT 0 CHECK ("total" >= 0),
  "reserved" INTEGER NOT NULL DEFAULT 0 CHECK ("reserved" >= 0 AND "reserved" <= "total"),
  "lowStockThreshold" INTEGER NOT NULL DEFAULT 10 CHECK ("lowStockThreshold" >= 0),
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE ("productId", "variantId")
);

-- The pair constraint covers variants; this also limits each product to one default row.
CREATE UNIQUE INDEX IF NOT EXISTS "idx_inventory_stock_product_without_variant"
  ON "inventory_stock" ((CAST(CASE WHEN "variantId" IS NULL THEN "productId" END AS TEXT)));

CREATE TABLE IF NOT EXISTS "inventory_reservations" (
  "id" UUID PRIMARY KEY NOT NULL DEFAULT gen_random_uuid(),
  "productId" TEXT NOT NULL,
  "variantId" TEXT,
  "quantity" INTEGER NOT NULL CHECK ("quantity" >= 1),
  "orderId" TEXT NOT NULL,
  -- The authenticated user who created this reservation. Bound at reserve time
  -- so release/confirm can verify ownership (owner or admin) — a reservation is
  -- tied to a caller's cart/order, not the shared catalog.
  "userId" TEXT CHECK (length("userId") > 0),
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS "inventory_movements" (
  "id" UUID PRIMARY KEY NOT NULL DEFAULT gen_random_uuid(),
  "productId" TEXT NOT NULL,
  "variantId" TEXT,
  "type" TEXT NOT NULL CHECK ("type" IN ('adjustment', 'reservation', 'release', 'confirmation')),
  "quantity" INTEGER NOT NULL,
  "reason" TEXT,
  "referenceId" TEXT,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "idx_inventory_movements_product_created"
  ON "inventory_movements" ("productId", "createdAt" DESC);

-- Reservations created before ownership was introduced remain admin-only.
ALTER TABLE "inventory_reservations" ADD COLUMN IF NOT EXISTS "userId" TEXT CHECK (length("userId") > 0);
