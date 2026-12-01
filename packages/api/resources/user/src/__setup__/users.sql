CREATE TABLE IF NOT EXISTS "users" (
  "id" uuid PRIMARY KEY NOT NULL,
  "createdAt" timestamptz DEFAULT current_timestamp NOT NULL,
  "updatedAt" timestamptz DEFAULT current_timestamp NOT NULL,
  "username" varchar(255),
  "name" text,
  "email" varchar(1023) UNIQUE,
  "emailVerified" boolean DEFAULT false NOT NULL,
  "avatar" text,
  "bio" text,
  "twoFactorEnabled" boolean DEFAULT false NOT NULL,
  "oauthServer" text,
  "oauthId" text,
  "oauthData" jsonb,
  "planKey" text,
  "planExpiresAt" timestamptz,
  "planAutoRenews" boolean DEFAULT false NOT NULL
);
CREATE INDEX IF NOT EXISTS "users_createdAt_index" ON "users" ("createdAt");
CREATE INDEX IF NOT EXISTS "users_updatedAt_index" ON "users" ("updatedAt");
CREATE UNIQUE INDEX IF NOT EXISTS "users_username_unique" ON "users" ("username");
CREATE UNIQUE INDEX IF NOT EXISTS "users_oauth_identity_unique" ON "users" ("oauthServer", "oauthId");
