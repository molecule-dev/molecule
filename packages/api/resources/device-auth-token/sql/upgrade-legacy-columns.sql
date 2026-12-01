-- Run only against the old package schema that has the quoted "hashedToken" column.
ALTER TABLE "device_auth_tokens" RENAME COLUMN "createdAt" TO "created_at";
ALTER TABLE "device_auth_tokens" RENAME COLUMN "deviceId" TO "device_id";
ALTER TABLE "device_auth_tokens" RENAME COLUMN "hashedToken" TO "hashed_token";
ALTER TABLE "device_auth_tokens" RENAME COLUMN "lastUsedAt" TO "last_used_at";
ALTER TABLE "device_auth_tokens" RENAME COLUMN "lastUsedIp" TO "last_used_ip";
ALTER TABLE "device_auth_tokens" RENAME COLUMN "expiresAt" TO "expires_at";
ALTER TABLE "device_auth_tokens" RENAME COLUMN "revokedAt" TO "revoked_at";

DROP INDEX IF EXISTS "device_auth_tokens_deviceId_index";
CREATE INDEX IF NOT EXISTS "device_auth_tokens_device_created_index"
  ON "device_auth_tokens" ("device_id", "created_at" DESC);
