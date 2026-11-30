-- Draft/publish status on an article: "articles"."status" ('draft' | 'published',
-- defaulting to 'published' for backwards compatibility) and "articles"."publishedAt"
-- let blogs support drafting, publishing, and unpublishing posts without custom tables.
--
-- Why this is its own file: a database that already applied articles.sql never
-- re-runs it — "_molecule_migrations" records each setup file once — so these
-- columns reach existing databases through this upgrade file.
--
-- The CREATE repeats articles.sql's "articles" (see setup-sql.test.ts). In a
-- scaffolded app it is a no-op — articles.sql sorts first — and it lets the
-- scaffolding tool discover this file via the table it declares.
CREATE TABLE IF NOT EXISTS "articles" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "slug" VARCHAR(255) NOT NULL UNIQUE,
  "title" VARCHAR(300) NOT NULL,
  "description" TEXT NOT NULL DEFAULT '',
  "body" TEXT NOT NULL,
  "tagList" TEXT NOT NULL DEFAULT '[]',
  "authorId" UUID NOT NULL,
  "status" VARCHAR(20) NOT NULL DEFAULT 'published' CHECK ("status" IN ('draft', 'published')),
  "publishedAt" TIMESTAMPTZ,
  "metadata" TEXT NOT NULL DEFAULT '{}',
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Upgrade a database whose "articles" predates draft/publish status or metadata. Every
-- database bond accepts this form (native on Postgres/PGlite; guarded on SQLite/MySQL).
ALTER TABLE "articles" ADD COLUMN IF NOT EXISTS "status" VARCHAR(20) NOT NULL DEFAULT 'published';
ALTER TABLE "articles" ADD COLUMN IF NOT EXISTS "publishedAt" TIMESTAMPTZ;
ALTER TABLE "articles" ADD COLUMN IF NOT EXISTS "metadata" TEXT NOT NULL DEFAULT '{}';
CREATE INDEX IF NOT EXISTS "idx_articles_status" ON "articles" ("status");
CREATE INDEX IF NOT EXISTS "idx_articles_status_published" ON "articles" ("status", "publishedAt" DESC, "createdAt" DESC);
