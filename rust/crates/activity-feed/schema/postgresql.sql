CREATE TABLE IF NOT EXISTS "activities" (
  "id" UUID PRIMARY KEY NOT NULL DEFAULT gen_random_uuid(),
  "actorId" VARCHAR(255) NOT NULL,
  "action" VARCHAR(255) NOT NULL,
  "resourceType" VARCHAR(255) NOT NULL,
  "resourceId" VARCHAR(255) NOT NULL,
  "metadata" JSONB,
  -- Both runtimes serialize seen cursor timestamps at millisecond precision.
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "idx_activities_createdAt" ON "activities" ("createdAt" DESC);
CREATE INDEX IF NOT EXISTS "idx_activities_resource" ON "activities" ("resourceType", "resourceId", "createdAt" DESC);
CREATE INDEX IF NOT EXISTS "idx_activities_actor" ON "activities" ("actorId");

CREATE TABLE IF NOT EXISTS "activity_seen_status" (
  "userId" VARCHAR(255) PRIMARY KEY NOT NULL,
  "lastSeenActivityId" UUID NOT NULL,
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
);
