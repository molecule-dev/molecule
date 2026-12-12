CREATE TABLE IF NOT EXISTS "room_types" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "propertyId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "description" TEXT,
  "capacity" INTEGER NOT NULL CHECK ("capacity" >= 1),
  "baseRateCents" INTEGER NOT NULL CHECK ("baseRateCents" >= 0),
  "currency" TEXT NOT NULL,
  "amenities" TEXT,
  "photos" TEXT,
  "totalUnits" INTEGER NOT NULL DEFAULT 0 CHECK ("totalUnits" >= 0),
  "active" BOOLEAN NOT NULL DEFAULT TRUE,
  "metadata" TEXT,
  "createdAt" TEXT NOT NULL,
  "updatedAt" TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS "idx_room_types_propertyId" ON "room_types" ("propertyId");
CREATE INDEX IF NOT EXISTS "idx_room_types_active" ON "room_types" ("active");
CREATE INDEX IF NOT EXISTS "idx_room_types_capacity" ON "room_types" ("capacity");
