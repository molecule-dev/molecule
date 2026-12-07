package moderationpipeline

import (
	"context"
	"errors"

	"github.com/molecule-dev/molecule/go/core/database"
)

var auditSchema = []string{
	`CREATE TABLE IF NOT EXISTS "moderation_audit_log" (
		"id" UUID PRIMARY KEY NOT NULL, "owner_id" UUID, "content_excerpt" TEXT NOT NULL,
		"decision" VARCHAR(20) NOT NULL, "matched_category" VARCHAR(40),
		"scores" JSONB NOT NULL DEFAULT '[]', "reasoning" TEXT,
		"resource_type" VARCHAR(80), "resource_id" VARCHAR(255),
		"created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
	)`,
	`CREATE INDEX IF NOT EXISTS "moderation_audit_log_owner_id_index" ON "moderation_audit_log" ("owner_id")`,
	`CREATE INDEX IF NOT EXISTS "moderation_audit_log_resource_index" ON "moderation_audit_log" ("resource_type", "resource_id")`,
	`CREATE INDEX IF NOT EXISTS "moderation_audit_log_created_at_index" ON "moderation_audit_log" ("created_at" DESC)`,
	`CREATE INDEX IF NOT EXISTS "moderation_audit_log_decision_index" ON "moderation_audit_log" ("decision")`,
}

// Migrate initializes the audit table and its list/filter indexes.
func Migrate(ctx context.Context, pool database.Pool) error {
	if pool == nil {
		return errors.New("moderation audit migration: database is unavailable")
	}
	tx, err := pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Close()
	for _, statement := range auditSchema {
		if _, err := tx.Exec(ctx, statement); err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}
