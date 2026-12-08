CREATE TABLE IF NOT EXISTS "reviews" (
  "id" UUID PRIMARY KEY NOT NULL,
  "resourceType" VARCHAR(255) NOT NULL,
  "resourceId" VARCHAR(255) NOT NULL,
  "userId" UUID NOT NULL,
  "rating" INTEGER NOT NULL CHECK ("rating" BETWEEN 1 AND 5),
  "title" VARCHAR(200) NOT NULL,
  "body" TEXT NOT NULL,
  "helpful" INTEGER NOT NULL DEFAULT 0 CHECK ("helpful" >= 0),
  "createdAt" TIMESTAMPTZ NOT NULL,
  "updatedAt" TIMESTAMPTZ NOT NULL,
  UNIQUE ("resourceType", "resourceId", "userId")
);
CREATE INDEX IF NOT EXISTS "idx_reviews_user" ON "reviews" ("userId");
CREATE INDEX IF NOT EXISTS "idx_reviews_rating" ON "reviews" ("resourceType", "resourceId", "rating");
CREATE TABLE IF NOT EXISTS "review_helpful" (
  "reviewId" UUID NOT NULL REFERENCES "reviews" ("id") ON DELETE CASCADE,
  "userId" UUID NOT NULL,
  "createdAt" TIMESTAMPTZ NOT NULL,
  PRIMARY KEY ("reviewId", "userId")
);
CREATE INDEX IF NOT EXISTS "idx_review_helpful_user" ON "review_helpful" ("userId");
