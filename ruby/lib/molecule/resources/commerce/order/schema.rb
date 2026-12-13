# frozen_string_literal: true

module Molecule
  module Resources
    module Commerce
      module Order
        ORDERS_SQL = <<~SQL
          CREATE TABLE IF NOT EXISTS "orders" (
            "id" UUID PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
            "userId" UUID NOT NULL,
            "status" VARCHAR(20) NOT NULL DEFAULT 'pending'
              CHECK ("status" IN ('pending', 'confirmed', 'processing', 'shipped', 'delivered', 'cancelled', 'refunded')),
            "subtotal" NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK ("subtotal" >= 0),
            "tax" NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK ("tax" >= 0),
            "shipping" NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK ("shipping" >= 0),
            "discount" NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK ("discount" >= 0),
            "total" NUMERIC(12,2) NOT NULL DEFAULT 0,
            "shippingAddress" JSONB,
            "billingAddress" JSONB,
            "paymentId" VARCHAR(255),
            "notes" TEXT,
            "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
            "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
          );

          CREATE INDEX IF NOT EXISTS "idx_orders_userId" ON "orders" ("userId");
          CREATE INDEX IF NOT EXISTS "idx_orders_status" ON "orders" ("status");
          CREATE INDEX IF NOT EXISTS "idx_orders_createdAt" ON "orders" ("createdAt" DESC);

          CREATE TABLE IF NOT EXISTS "order_items" (
            "id" UUID PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
            "orderId" UUID NOT NULL REFERENCES "orders" ("id") ON DELETE CASCADE,
            "productId" VARCHAR(255) NOT NULL,
            "variantId" VARCHAR(255),
            "name" VARCHAR(255) NOT NULL,
            "price" NUMERIC(12,2) NOT NULL CHECK ("price" >= 0),
            "quantity" INTEGER NOT NULL DEFAULT 1 CHECK ("quantity" >= 1),
            "image" TEXT,
            "position" INTEGER NOT NULL DEFAULT 0 CHECK ("position" >= 0)
          );

          CREATE INDEX IF NOT EXISTS "idx_order_items_orderId" ON "order_items" ("orderId");

          CREATE TABLE IF NOT EXISTS "order_events" (
            "id" UUID PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
            "orderId" UUID NOT NULL REFERENCES "orders" ("id") ON DELETE CASCADE,
            "status" VARCHAR(20) NOT NULL
              CHECK ("status" IN ('pending', 'confirmed', 'processing', 'shipped', 'delivered', 'cancelled', 'refunded')),
            "metadata" JSONB,
            "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now()
          );

          CREATE INDEX IF NOT EXISTS "idx_order_events_orderId" ON "order_events" ("orderId");
        SQL

        POSITION_SQL = <<~SQL
          ALTER TABLE "order_items" ADD COLUMN IF NOT EXISTS "position" INTEGER NOT NULL DEFAULT 0 CHECK ("position" >= 0);
        SQL

        SCHEMA_SQL = "#{ORDERS_SQL}\n#{POSITION_SQL}".freeze
      end
    end
  end
end
