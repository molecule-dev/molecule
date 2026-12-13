# frozen_string_literal: true

module Molecule
  module Resources
    module Commerce
      module Cart
        CARTS_SQL = <<~SQL
          CREATE TABLE IF NOT EXISTS "carts" (
            "id" UUID PRIMARY KEY NOT NULL DEFAULT gen_random_uuid(),
            "userId" TEXT NOT NULL CHECK (length("userId") > 0),
            "coupon" JSONB,
            "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
            "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
          );

          CREATE INDEX IF NOT EXISTS "carts_userId_idx" ON "carts" ("userId");

          CREATE TABLE IF NOT EXISTS "cart_items" (
            "id" UUID PRIMARY KEY NOT NULL DEFAULT gen_random_uuid(),
            "cartId" UUID NOT NULL REFERENCES "carts"("id") ON DELETE CASCADE,
            "productId" TEXT NOT NULL,
            "variantId" TEXT,
            "name" TEXT NOT NULL,
            "price" NUMERIC(10, 2) NOT NULL CHECK ("price" >= 0),
            "quantity" INTEGER NOT NULL DEFAULT 1 CHECK ("quantity" >= 1),
            "image" TEXT,
            "metadata" JSONB,
            "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now()
          );

          CREATE INDEX IF NOT EXISTS "cart_items_cartId_idx" ON "cart_items" ("cartId", "createdAt");
        SQL

        COUPONS_SQL = <<~SQL
          CREATE TABLE IF NOT EXISTS "coupons" (
            "id" UUID PRIMARY KEY NOT NULL DEFAULT gen_random_uuid(),
            "code" TEXT NOT NULL UNIQUE CHECK (length("code") > 0),
            "type" TEXT NOT NULL CHECK ("type" IN ('percentage', 'fixed')),
            "value" NUMERIC(12, 2) NOT NULL CHECK ("value" >= 0),
            "active" BOOLEAN NOT NULL DEFAULT true
          );
        SQL

        SCHEMA_SQL = "#{CARTS_SQL}\n#{COUPONS_SQL}".freeze
      end
    end
  end
end
