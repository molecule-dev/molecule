CREATE TABLE IF NOT EXISTS "device_auth_tokens" (
  "id" text PRIMARY KEY NOT NULL,
  "created_at" text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
  "device_id" text NOT NULL,
  "hashed_token" text UNIQUE NOT NULL,
  "masked" text NOT NULL,
  "scopes" text NOT NULL,
  "last_used_at" text,
  "last_used_ip" text,
  "expires_at" text,
  "revoked_at" text,
  "version" integer NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS "device_auth_tokens_device_created_index" ON "device_auth_tokens" ("device_id", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "device_auth_tokens_revokedAt_index" ON "device_auth_tokens" ("revoked_at");
CREATE INDEX IF NOT EXISTS "device_auth_tokens_expiresAt_index" ON "device_auth_tokens" ("expires_at");
