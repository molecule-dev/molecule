CREATE TABLE IF NOT EXISTS "streaks" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "user_id" UUID NOT NULL,
  "activity_kind" VARCHAR(64) NOT NULL,
  "current_streak" INTEGER NOT NULL DEFAULT 0 CHECK ("current_streak" >= 0),
  "longest_streak" INTEGER NOT NULL DEFAULT 0 CHECK ("longest_streak" >= "current_streak"),
  "last_activity_date" TIMESTAMPTZ,
  "freezes_used" INTEGER NOT NULL DEFAULT 0 CHECK ("freezes_used" >= 0),
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE ("user_id", "activity_kind")
);

CREATE INDEX IF NOT EXISTS "idx_streaks_activity" ON "streaks" ("activity_kind");
