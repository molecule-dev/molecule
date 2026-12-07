package app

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
