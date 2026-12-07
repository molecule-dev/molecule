package database

import (
	"context"
	"errors"
	"fmt"

	"github.com/molecule-dev/molecule/go/core/database"
)

func (p *Provider) migrate(ctx context.Context, pool database.Pool) (err error) {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, tx.Close()) }()
	notifications := `"` + p.notifications + `"`
	preferences := `"` + p.preferences + `"`
	for _, sql := range []string{
		`CREATE TABLE IF NOT EXISTS ` + notifications + ` (
			"id" UUID PRIMARY KEY NOT NULL, "user_id" UUID NOT NULL, "type" TEXT NOT NULL, "title" TEXT NOT NULL,
			"body" TEXT NOT NULL, "read" BOOLEAN NOT NULL DEFAULT FALSE, "data" JSONB, "channels" JSONB,
			"created_at" TIMESTAMPTZ NOT NULL, "updated_at" TIMESTAMPTZ NOT NULL
		)`,
		`CREATE INDEX IF NOT EXISTS "` + p.notifications + `_owner_time_idx" ON ` + notifications + ` ("user_id", "created_at" DESC)`,
		`CREATE INDEX IF NOT EXISTS "` + p.notifications + `_owner_read_idx" ON ` + notifications + ` ("user_id", "read")`,
		`CREATE TABLE IF NOT EXISTS ` + preferences + ` (
			"id" UUID PRIMARY KEY NOT NULL, "user_id" UUID NOT NULL UNIQUE, "email" BOOLEAN NOT NULL DEFAULT TRUE,
			"push" BOOLEAN NOT NULL DEFAULT TRUE, "sms" BOOLEAN NOT NULL DEFAULT FALSE, "channels" JSONB,
			"created_at" TIMESTAMPTZ NOT NULL, "updated_at" TIMESTAMPTZ NOT NULL
		)`,
	} {
		if _, err := tx.Exec(ctx, sql); err != nil {
			return fmt.Errorf("notificationcenter: initialize schema: %w", err)
		}
	}
	return tx.Commit(ctx)
}
