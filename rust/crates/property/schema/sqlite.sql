CREATE TABLE IF NOT EXISTS "properties" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "ownerId" TEXT,
  "name" VARCHAR(255) NOT NULL,
  "slug" VARCHAR(255) NOT NULL UNIQUE,
  "description" TEXT,
  "type" VARCHAR(20) NOT NULL DEFAULT 'apartment',
  "status" VARCHAR(20) NOT NULL DEFAULT 'draft',
  "addressLine1" VARCHAR(255) NOT NULL,
  "addressLine2" VARCHAR(255),
  "city" VARCHAR(120) NOT NULL,
  "region" VARCHAR(120),
  "postalCode" VARCHAR(32),
  "countryCode" VARCHAR(2) NOT NULL,
  "latitude" REAL CHECK ("latitude" BETWEEN -90 AND 90),
  "longitude" REAL CHECK ("longitude" BETWEEN -180 AND 180),
  "unitCount" INTEGER NOT NULL DEFAULT 0 CHECK ("unitCount" >= 0),
  "coverImageUrl" TEXT,
  "createdAt" TEXT NOT NULL,
  "updatedAt" TEXT NOT NULL,
  "deletedAt" TEXT
);

CREATE INDEX IF NOT EXISTS "idx_properties_ownerId" ON "properties" ("ownerId");
CREATE INDEX IF NOT EXISTS "idx_properties_status" ON "properties" ("status") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_properties_type" ON "properties" ("type") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS "idx_properties_city" ON "properties" ("city") WHERE "deletedAt" IS NULL;

CREATE TABLE IF NOT EXISTS "property_units" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "propertyId" TEXT NOT NULL REFERENCES "properties" ("id") ON DELETE CASCADE,
  "name" VARCHAR(120) NOT NULL,
  "description" TEXT,
  "floor" INTEGER,
  "bedrooms" INTEGER CHECK ("bedrooms" >= 0),
  "bathrooms" INTEGER CHECK ("bathrooms" >= 0),
  "maxOccupancy" INTEGER CHECK ("maxOccupancy" >= 0),
  "areaSquareMetres" REAL CHECK ("areaSquareMetres" >= 0),
  "isAvailable" BOOLEAN NOT NULL DEFAULT TRUE,
  "createdAt" TEXT NOT NULL,
  "updatedAt" TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS "idx_property_units_propertyId" ON "property_units" ("propertyId");

CREATE TABLE IF NOT EXISTS "property_photos" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "propertyId" TEXT NOT NULL REFERENCES "properties" ("id") ON DELETE CASCADE,
  "url" TEXT NOT NULL,
  "caption" TEXT,
  "position" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS "idx_property_photos_propertyId" ON "property_photos" ("propertyId");

CREATE TABLE IF NOT EXISTS "property_amenities" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "propertyId" TEXT NOT NULL REFERENCES "properties" ("id") ON DELETE CASCADE,
  "code" VARCHAR(64) NOT NULL,
  "label" VARCHAR(160) NOT NULL,
  "createdAt" TEXT NOT NULL,
  UNIQUE ("propertyId", "code")
);
