-- Active login sessions / devices per user (used by @molecule/api-resource-user
-- for server-side JWT session revocation on logout, plus optional push subscriptions).
CREATE TABLE IF NOT EXISTS "devices" (
  "id" uuid PRIMARY KEY NOT NULL,
  "createdAt" timestamptz DEFAULT current_timestamp NOT NULL,
  "updatedAt" timestamptz DEFAULT current_timestamp NOT NULL,
  "userId" uuid NOT NULL,
  "name" text,
  "pushPlatform" text,
  "pushSubscription" jsonb,
  "hasPushSubscription" boolean
);
CREATE INDEX IF NOT EXISTS "devices_createdAt_index" ON "devices" ("createdAt");
CREATE INDEX IF NOT EXISTS "devices_updatedAt_index" ON "devices" ("updatedAt");
CREATE INDEX IF NOT EXISTS "devices_userId_createdAt_index" ON "devices" ("userId", "createdAt");
CREATE INDEX IF NOT EXISTS "devices_userId_updatedAt_index" ON "devices" ("userId", "updatedAt");
