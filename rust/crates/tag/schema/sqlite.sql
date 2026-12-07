CREATE TABLE IF NOT EXISTS "tags" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "name" VARCHAR(100) NOT NULL,
  "slug" VARCHAR(120) NOT NULL UNIQUE,
  "color" VARCHAR(7),
  "description" TEXT,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS "resource_tags" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "tagId" TEXT NOT NULL REFERENCES "tags"("id") ON DELETE CASCADE,
  "resourceType" VARCHAR(50) NOT NULL,
  "resourceId" TEXT NOT NULL,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE("tagId", "resourceType", "resourceId")
);

CREATE INDEX IF NOT EXISTS "idx_resource_tags_resource" ON "resource_tags"("resourceType", "resourceId");
