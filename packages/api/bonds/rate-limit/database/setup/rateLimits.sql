CREATE TABLE IF NOT EXISTS "rateLimits" (
  "key" text PRIMARY KEY NOT NULL,
  "consumed" integer NOT NULL DEFAULT 0,
  "windowStart" bigint NOT NULL,
  "windowMs" integer NOT NULL,
  "max" integer NOT NULL,
  "expiresAt" bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS "rateLimits_expiresAt_index" ON "rateLimits" ("expiresAt");
