CREATE TABLE IF NOT EXISTS "products" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "name" VARCHAR(255) NOT NULL,
  "slug" VARCHAR(255) NOT NULL UNIQUE,
  "description" TEXT,
  "price" BIGINT NOT NULL DEFAULT 0 CHECK ("price" >= 0),
  "currency" VARCHAR(3) NOT NULL DEFAULT 'USD',
  "status" VARCHAR(20) NOT NULL DEFAULT 'draft',
  "imageUrl" TEXT,
  "sku" VARCHAR(100),
  "inventory" INTEGER CHECK ("inventory" >= 0),
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "deletedAt" TEXT
);

CREATE INDEX IF NOT EXISTS "idx_products_status" ON "products" ("status") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_products_sku" ON "products" ("sku") WHERE "sku" IS NOT NULL;

CREATE TABLE IF NOT EXISTS "product_variants" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "productId" TEXT NOT NULL REFERENCES "products" ("id") ON DELETE CASCADE,
  "name" VARCHAR(255) NOT NULL,
  "sku" VARCHAR(100),
  "price" BIGINT CHECK ("price" >= 0),
  "inventory" INTEGER CHECK ("inventory" >= 0),
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS "idx_product_variants_productId" ON "product_variants" ("productId");
