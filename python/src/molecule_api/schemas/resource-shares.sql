CREATE TABLE IF NOT EXISTS "resource-shares" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "resourceType" VARCHAR(255) NOT NULL,
  "resourceId" VARCHAR(255) NOT NULL,
  "principalType" VARCHAR(32) NOT NULL CHECK ("principalType" IN ('user', 'team', 'public')),
  "principalId" VARCHAR(255) NOT NULL,
  "role" VARCHAR(32) NOT NULL CHECK ("role" IN ('viewer', 'commenter', 'editor', 'owner')),
  "grantedBy" UUID,
  "expiresAt" TIMESTAMPTZ,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE ("resourceType", "resourceId", "principalType", "principalId")
);

CREATE INDEX IF NOT EXISTS "idx_resource_shares_principal"
  ON "resource-shares" ("principalType", "principalId");
CREATE INDEX IF NOT EXISTS "idx_resource_shares_expiry"
  ON "resource-shares" ("expiresAt");
