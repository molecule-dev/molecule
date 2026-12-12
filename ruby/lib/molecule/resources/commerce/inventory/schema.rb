# frozen_string_literal: true

module Molecule
  module Resources
    module Commerce
      module Inventory
        SCHEMA_SQL = <<~SQL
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

          CREATE UNIQUE INDEX IF NOT EXISTS "idx_inventory_stock_product_without_variant"
            ON "inventory_stock" ((CAST(CASE WHEN "variantId" IS NULL THEN "productId" END AS TEXT)));

          CREATE TABLE IF NOT EXISTS "inventory_reservations" (
            "id" UUID PRIMARY KEY NOT NULL DEFAULT gen_random_uuid(),
            "productId" TEXT NOT NULL,
            "variantId" TEXT,
            "quantity" INTEGER NOT NULL CHECK ("quantity" >= 1),
            "orderId" TEXT NOT NULL,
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

          ALTER TABLE "inventory_reservations" ADD COLUMN IF NOT EXISTS "userId" TEXT CHECK (length("userId") > 0);
        SQL
      end
    end
  end
end
