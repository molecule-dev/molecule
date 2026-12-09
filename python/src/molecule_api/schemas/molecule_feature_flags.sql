CREATE TABLE IF NOT EXISTS "molecule_feature_flags" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "name" text UNIQUE NOT NULL,
  "enabled" boolean NOT NULL,
  "description" text,
  "rules" text,
  "percentage" integer,
  "created_at" timestamptz NOT NULL,
  "updated_at" timestamptz NOT NULL
);
