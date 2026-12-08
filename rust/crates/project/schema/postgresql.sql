CREATE TABLE IF NOT EXISTS "projects" (
  "id" UUID PRIMARY KEY NOT NULL,
  "userId" TEXT NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "name" TEXT NOT NULL,
  "slug" TEXT NOT NULL UNIQUE,
  "projectType" TEXT NOT NULL DEFAULT 'api',
  "framework" TEXT,
  "packages" JSONB NOT NULL DEFAULT '[]',
  "templateSlug" TEXT,
  "brandingSpec" JSONB,
  "envVars" JSONB NOT NULL DEFAULT '{}',
  "sandboxId" TEXT,
  "sandboxStatus" TEXT NOT NULL DEFAULT 'stopped',
  "productionRegion" TEXT,
  "lastActiveAt" TIMESTAMPTZ,
  "settings" JSONB NOT NULL DEFAULT '{}',
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "idx_projects_user_updated" ON "projects" ("userId", "updatedAt" DESC);
