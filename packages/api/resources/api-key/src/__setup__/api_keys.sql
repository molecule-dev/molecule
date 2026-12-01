CREATE TABLE IF NOT EXISTS "api_keys" (
  "id" uuid PRIMARY KEY NOT NULL DEFAULT gen_random_uuid(),
  "created_at" timestamptz DEFAULT current_timestamp NOT NULL,
  "user_id" uuid NOT NULL,
  "name" text NOT NULL,
  "hashed_token" text UNIQUE NOT NULL,
  "masked" text NOT NULL,
  "scopes" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "last_used_at" timestamptz,
  "expires_at" timestamptz,
  "revoked_at" timestamptz,
  "version" integer NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS "api_keys_userId_index" ON "api_keys" ("user_id");
CREATE INDEX IF NOT EXISTS "api_keys_revokedAt_index" ON "api_keys" ("revoked_at");
CREATE INDEX IF NOT EXISTS "api_keys_expiresAt_index" ON "api_keys" ("expires_at");
