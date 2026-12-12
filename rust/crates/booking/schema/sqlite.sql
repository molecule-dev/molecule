CREATE TABLE IF NOT EXISTS "bookings" (
  "id" UUID PRIMARY KEY NOT NULL,
  -- The session subject can come from an external identity provider.
  "userId" TEXT NOT NULL CHECK (length("userId") > 0),
  "resourceType" TEXT NOT NULL,
  "resourceId" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending'
    CHECK ("status" IN ('pending', 'confirmed', 'cancelled', 'completed', 'no-show')),
  "startTime" TIMESTAMPTZ NOT NULL,
  "endTime" TIMESTAMPTZ NOT NULL,
  "duration" INTEGER NOT NULL CHECK ("duration" >= 1),
  "notes" TEXT,
  "metadata" TEXT,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT current_timestamp,
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT current_timestamp
);

CREATE INDEX IF NOT EXISTS "idx_bookings_userId" ON "bookings" ("userId", "startTime" DESC);
CREATE INDEX IF NOT EXISTS "idx_bookings_resource" ON "bookings" ("resourceType", "resourceId", "startTime");
CREATE INDEX IF NOT EXISTS "idx_bookings_status" ON "bookings" ("status");
CREATE INDEX IF NOT EXISTS "idx_bookings_startTime" ON "bookings" ("startTime");
