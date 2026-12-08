CREATE TABLE IF NOT EXISTS "resource-shares" (
  "id" UUID PRIMARY KEY NOT NULL,
  "resourceType" VARCHAR(255) NOT NULL,
  "resourceId" VARCHAR(255) NOT NULL,
  "principalType" VARCHAR(32) NOT NULL CHECK ("principalType" IN ('user', 'team', 'public')),
  "principalId" VARCHAR(255) NOT NULL,
  "role" VARCHAR(32) NOT NULL CHECK ("role" IN ('viewer', 'commenter', 'editor', 'owner')),
  "grantedBy" UUID,
  "expiresAt" TIMESTAMPTZ,
  "createdAt" TIMESTAMPTZ NOT NULL,
  "updatedAt" TIMESTAMPTZ NOT NULL,
  UNIQUE ("resourceType", "resourceId", "principalType", "principalId")
);

CREATE INDEX IF NOT EXISTS "idx_resource_shares_principal"
  ON "resource-shares" ("principalType", "principalId");
CREATE INDEX IF NOT EXISTS "idx_resource_shares_expiry"
  ON "resource-shares" ("expiresAt");

CREATE TABLE IF NOT EXISTS "resource-share-links" (
  "id" UUID PRIMARY KEY NOT NULL,
  "resourceType" VARCHAR(255) NOT NULL,
  "resourceId" VARCHAR(255) NOT NULL,
  "slug" VARCHAR(64) NOT NULL UNIQUE,
  "role" VARCHAR(32) NOT NULL CHECK ("role" IN ('viewer', 'commenter', 'editor', 'owner')),
  "createdBy" UUID,
  "expiresAt" TIMESTAMPTZ,
  "revokedAt" TIMESTAMPTZ,
  "createdAt" TIMESTAMPTZ NOT NULL,
  "updatedAt" TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS "idx_resource_share_links_resource"
  ON "resource-share-links" ("resourceType", "resourceId");
