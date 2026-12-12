CREATE TABLE IF NOT EXISTS "activities" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "actorId" TEXT NOT NULL,
  "action" TEXT NOT NULL,
  "resourceType" TEXT NOT NULL,
  "resourceId" TEXT NOT NULL,
  "metadata" TEXT,
  "createdAt" TEXT NOT NULL DEFAULT (STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'NOW'))
);

CREATE INDEX IF NOT EXISTS "idx_activities_createdAt" ON "activities" ("createdAt" DESC);
CREATE INDEX IF NOT EXISTS "idx_activities_resource" ON "activities" ("resourceType", "resourceId", "createdAt" DESC);
CREATE INDEX IF NOT EXISTS "idx_activities_actor" ON "activities" ("actorId");

CREATE TABLE IF NOT EXISTS "activity_seen_status" (
  "userId" TEXT PRIMARY KEY NOT NULL,
  "lastSeenActivityId" TEXT NOT NULL,
  "updatedAt" TEXT NOT NULL DEFAULT (STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'NOW'))
);
