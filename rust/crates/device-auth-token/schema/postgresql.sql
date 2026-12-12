CREATE TABLE IF NOT EXISTS "device_auth_tokens" (
  "id" uuid PRIMARY KEY NOT NULL DEFAULT gen_random_uuid(),
  "created_at" timestamptz DEFAULT current_timestamp NOT NULL,
  "device_id" uuid NOT NULL,
  "hashed_token" text UNIQUE NOT NULL,
  "masked" text NOT NULL,
  "scopes" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "last_used_at" timestamptz,
  "last_used_ip" text,
  "expires_at" timestamptz,
  "revoked_at" timestamptz,
  "version" integer NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS "device_auth_tokens_device_created_index" ON "device_auth_tokens" ("device_id", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "device_auth_tokens_revokedAt_index" ON "device_auth_tokens" ("revoked_at");
CREATE INDEX IF NOT EXISTS "device_auth_tokens_expiresAt_index" ON "device_auth_tokens" ("expires_at");
