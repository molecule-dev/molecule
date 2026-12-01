-- Run only against the old package schema that has the quoted "hashedToken" column.
ALTER TABLE "api_keys" RENAME COLUMN "createdAt" TO "created_at";
ALTER TABLE "api_keys" RENAME COLUMN "userId" TO "user_id";
ALTER TABLE "api_keys" RENAME COLUMN "hashedToken" TO "hashed_token";
ALTER TABLE "api_keys" RENAME COLUMN "lastUsedAt" TO "last_used_at";
ALTER TABLE "api_keys" RENAME COLUMN "expiresAt" TO "expires_at";
ALTER TABLE "api_keys" RENAME COLUMN "revokedAt" TO "revoked_at";
