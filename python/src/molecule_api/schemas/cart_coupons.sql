CREATE TABLE IF NOT EXISTS "coupons" (
  "id" UUID PRIMARY KEY NOT NULL DEFAULT gen_random_uuid(),
  "code" TEXT NOT NULL UNIQUE CHECK (length("code") > 0),
  "type" TEXT NOT NULL CHECK ("type" IN ('percentage', 'fixed')),
  "value" NUMERIC(12, 2) NOT NULL CHECK ("value" >= 0),
  "active" BOOLEAN NOT NULL DEFAULT true
);
