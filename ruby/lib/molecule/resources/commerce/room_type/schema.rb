# frozen_string_literal: true

module Molecule
  module Resources
    module Commerce
      module RoomType
        SCHEMA_SQL = <<~SQL
          CREATE TABLE IF NOT EXISTS "room_types" (
            "id" UUID PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
            "propertyId" TEXT NOT NULL,
            "name" TEXT NOT NULL,
            "description" TEXT,
            "capacity" INTEGER NOT NULL CHECK ("capacity" >= 1),
            "baseRateCents" INTEGER NOT NULL CHECK ("baseRateCents" >= 0),
            "currency" TEXT NOT NULL,
            "amenities" JSONB,
            "photos" JSONB,
            "totalUnits" INTEGER NOT NULL DEFAULT 0 CHECK ("totalUnits" >= 0),
            "active" BOOLEAN NOT NULL DEFAULT TRUE,
            "metadata" JSONB,
            "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
            "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
          );

          CREATE INDEX IF NOT EXISTS "idx_room_types_propertyId" ON "room_types" ("propertyId");
          CREATE INDEX IF NOT EXISTS "idx_room_types_active" ON "room_types" ("active");
          CREATE INDEX IF NOT EXISTS "idx_room_types_capacity" ON "room_types" ("capacity");
        SQL
      end
    end
  end
end
