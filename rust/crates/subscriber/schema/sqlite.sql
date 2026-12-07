CREATE TABLE IF NOT EXISTS "subscribers" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "channel" TEXT NOT NULL CHECK ("channel" IN ('email', 'sms', 'webhook')),
  "address" TEXT NOT NULL,
  "topic" TEXT,
  "status" TEXT NOT NULL DEFAULT 'pending' CHECK ("status" IN ('pending', 'confirmed', 'unsubscribed')),
  "confirmToken" TEXT NOT NULL,
  "unsubscribeToken" TEXT NOT NULL,
  "metadata" TEXT,
  "confirmedAt" TEXT,
  "unsubscribedAt" TEXT,
  "createdAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updatedAt" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS "idx_subscribers_channel_address_topic"
  ON "subscribers" ("channel", "address", COALESCE("topic", ''));
CREATE UNIQUE INDEX IF NOT EXISTS "idx_subscribers_confirmToken" ON "subscribers" ("confirmToken");
CREATE UNIQUE INDEX IF NOT EXISTS "idx_subscribers_unsubscribeToken"
  ON "subscribers" ("unsubscribeToken");
CREATE INDEX IF NOT EXISTS "idx_subscribers_status" ON "subscribers" ("status");
CREATE INDEX IF NOT EXISTS "idx_subscribers_topic" ON "subscribers" ("topic");
