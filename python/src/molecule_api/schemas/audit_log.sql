CREATE TABLE IF NOT EXISTS "audit_log" (
  "id" uuid PRIMARY KEY NOT NULL,
  "actor" text NOT NULL,
  "action" text NOT NULL,
  "resource" text NOT NULL,
  "resource_id" text,
  "details" text,
  "ip" text,
  "user_agent" text,
  "timestamp" timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS "audit_log_timestamp" ON "audit_log" ("timestamp" DESC);
