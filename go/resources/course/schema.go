package course

import (
	"context"

	"github.com/molecule-dev/molecule/go/core/database"
)

var schema = []string{
	`CREATE TABLE IF NOT EXISTS "courses" (
		"id" UUID PRIMARY KEY NOT NULL, "org_id" UUID NOT NULL, "title" TEXT NOT NULL, "description" TEXT, "slug" TEXT,
		"status" TEXT NOT NULL DEFAULT 'draft' CHECK ("status" IN ('draft','published','archived')),
		"created_by" UUID NOT NULL, "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP, "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
	)`,
	`CREATE UNIQUE INDEX IF NOT EXISTS "courses_org_slug_idx" ON "courses" ("org_id","slug") WHERE "slug" IS NOT NULL`,
	`CREATE INDEX IF NOT EXISTS "courses_org_status_idx" ON "courses" ("org_id","status")`,
	`CREATE TABLE IF NOT EXISTS "course_modules" (
		"id" UUID PRIMARY KEY NOT NULL, "course_id" UUID NOT NULL REFERENCES "courses" ("id") ON DELETE CASCADE, "title" TEXT NOT NULL,
		"sort_order" INTEGER NOT NULL DEFAULT 0, "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP, "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
	)`,
	`CREATE INDEX IF NOT EXISTS "course_modules_course_idx" ON "course_modules" ("course_id","sort_order")`,
	`CREATE TABLE IF NOT EXISTS "course_module_items" (
		"id" UUID PRIMARY KEY NOT NULL, "module_id" UUID NOT NULL REFERENCES "course_modules" ("id") ON DELETE CASCADE,
		"kind" TEXT NOT NULL CHECK ("kind" IN ('video','reading','quiz','assignment')), "payload" JSONB NOT NULL DEFAULT '{}',
		"sort_order" INTEGER NOT NULL DEFAULT 0, "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP, "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
	)`,
	`CREATE INDEX IF NOT EXISTS "course_module_items_module_idx" ON "course_module_items" ("module_id","sort_order")`,
	`CREATE TABLE IF NOT EXISTS "course_enrollments" (
		"id" UUID PRIMARY KEY NOT NULL, "user_id" UUID NOT NULL, "course_id" UUID NOT NULL REFERENCES "courses" ("id") ON DELETE CASCADE,
		"role" TEXT NOT NULL DEFAULT 'student' CHECK ("role" IN ('student','instructor','ta','observer')),
		"status" TEXT NOT NULL DEFAULT 'active' CHECK ("status" IN ('active','invited','completed','dropped')),
		"enrolled_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP, "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
	)`,
	`CREATE UNIQUE INDEX IF NOT EXISTS "course_enrollments_user_course_idx" ON "course_enrollments" ("user_id","course_id")`,
	`CREATE INDEX IF NOT EXISTS "course_enrollments_course_role_idx" ON "course_enrollments" ("course_id","role","status")`,
}

// Migrate installs the course tables using the caller's transaction.
func Migrate(ctx context.Context, tx database.Transaction) error {
	for _, statement := range schema {
		if _, err := tx.Exec(ctx, statement); err != nil {
			return err
		}
	}
	return nil
}
