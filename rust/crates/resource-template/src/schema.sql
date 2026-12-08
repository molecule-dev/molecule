CREATE TABLE IF NOT EXISTS "resource-templates" (
  "id" UUID PRIMARY KEY NOT NULL,
  "resourceType" VARCHAR(255) NOT NULL,
  "slug" VARCHAR(255) NOT NULL,
  "name" VARCHAR(255) NOT NULL,
  "description" TEXT,
  "snapshot" JSONB NOT NULL,
  "variables" JSONB NOT NULL DEFAULT '[]',
  "tags" JSONB NOT NULL DEFAULT '[]',
  "version" INTEGER NOT NULL DEFAULT 1 CHECK ("version" >= 1),
  "isPublic" BOOLEAN NOT NULL DEFAULT FALSE,
  "createdBy" UUID,
  "createdAt" TIMESTAMPTZ NOT NULL,
  "updatedAt" TIMESTAMPTZ NOT NULL,
  UNIQUE ("resourceType", "slug")
);

CREATE INDEX IF NOT EXISTS "idx_resource_templates_creator"
  ON "resource-templates" ("createdBy");
CREATE INDEX IF NOT EXISTS "idx_resource_templates_public"
  ON "resource-templates" ("isPublic");
