CREATE TABLE IF NOT EXISTS "projects" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "userId" TEXT NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "name" TEXT NOT NULL,
  "slug" TEXT NOT NULL UNIQUE,
  "projectType" TEXT NOT NULL DEFAULT 'api',
  "framework" TEXT,
  "packages" TEXT NOT NULL DEFAULT '[]',
  "templateSlug" TEXT,
  "brandingSpec" TEXT,
  "envVars" TEXT NOT NULL DEFAULT '{}',
  "sandboxId" TEXT,
  "sandboxStatus" TEXT NOT NULL DEFAULT 'stopped',
  "productionRegion" TEXT,
  "lastActiveAt" TEXT,
  "settings" TEXT NOT NULL DEFAULT '{}',
  "createdAt" TEXT NOT NULL DEFAULT (STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'NOW')),
  "updatedAt" TEXT NOT NULL DEFAULT (STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'NOW'))
);

CREATE INDEX IF NOT EXISTS "idx_projects_user_updated" ON "projects" ("userId", "updatedAt" DESC);
