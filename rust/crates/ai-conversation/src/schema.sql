CREATE TABLE IF NOT EXISTS "conversations" (
  "id" UUID PRIMARY KEY NOT NULL,
  "projectId" UUID NOT NULL REFERENCES "projects"("id") ON DELETE CASCADE,
  "messages" JSONB NOT NULL DEFAULT '[]',
  "aiContext" JSONB NOT NULL DEFAULT '{}',
  "createdAt" TIMESTAMPTZ NOT NULL,
  "updatedAt" TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS "conversations_projectId_index" ON "conversations" ("projectId");
