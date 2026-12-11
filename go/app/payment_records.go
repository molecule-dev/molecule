package app

import (
	"context"
	"errors"

	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/payments"
	requestanalytics "github.com/molecule-dev/molecule/go/middleware/analytics"
	"github.com/molecule-dev/molecule/go/resources/payment"
)

type billingLedger struct {
	*payment.Ledger
	events *requestanalytics.Middleware
}

func (l *billingLedger) Store(ctx context.Context, record payments.Record) error {
	err := l.Ledger.Store(ctx, record)
	l.recordResult(record.UserID, record.Platform, record.ProductID, err)
	return err
}

func (l *billingLedger) recordResult(user, platform, product string, err error) {
	event := "payment.record_stored"
	switch {
	case errors.Is(err, payments.ErrRecordConflict):
		event = "payment.record_store_conflict"
	case err != nil:
		event = "payment.record_store_failed"
	}
	recordUserEvent(l.events, event, user, analytics.Properties{"platformKey": platform, "productId": product})
}

var paymentRecordSchema = []string{
	`CREATE TABLE IF NOT EXISTS "payments" (
		"id" UUID PRIMARY KEY NOT NULL, "createdAt" TIMESTAMPTZ NOT NULL, "updatedAt" TIMESTAMPTZ NOT NULL,
		"userId" UUID NOT NULL REFERENCES "users" ("id") ON DELETE CASCADE,
		"transactionId" TEXT, "productId" TEXT NOT NULL, "platformKey" TEXT NOT NULL DEFAULT '',
		"data" JSONB, "receipt" TEXT
	)`,
	`CREATE UNIQUE INDEX IF NOT EXISTS "payments_platformKey_transactionId_unique" ON "payments" ("platformKey", "transactionId")`,
	`CREATE INDEX IF NOT EXISTS "payments_user_platform_updated" ON "payments" ("userId", "platformKey", "updatedAt" DESC)`,
	`CREATE INDEX IF NOT EXISTS "payments_platform_idx" ON "payments" ("platformKey")`,
	`CREATE TABLE IF NOT EXISTS "payment_notification_cursors" (
		"id" UUID PRIMARY KEY NOT NULL, "platformKey" TEXT NOT NULL, "transactionId" TEXT NOT NULL,
		"eventId" TEXT NOT NULL, "occurredAt" BIGINT NOT NULL, "revoked" BOOLEAN NOT NULL,
		UNIQUE ("platformKey", "transactionId"),
		FOREIGN KEY ("platformKey", "transactionId") REFERENCES "payments" ("platformKey", "transactionId") ON DELETE CASCADE
	)`,
}
