CREATE TABLE IF NOT EXISTS "uptimeWindows" (
  "id" uuid PRIMARY KEY NOT NULL,
  "serviceId" uuid NOT NULL REFERENCES "services"("id") ON DELETE CASCADE,
  "window" varchar(10) NOT NULL CHECK ("window" IN ('1h', '24h', '7d', '30d', '90d')),
  "uptimePct" numeric(6,3) NOT NULL CHECK ("uptimePct" BETWEEN 0 AND 100),
  "totalChecks" integer NOT NULL CHECK ("totalChecks" >= 0),
  "upChecks" integer NOT NULL CHECK ("upChecks" BETWEEN 0 AND "totalChecks"),
  "avgLatencyMs" numeric(10,2) NOT NULL CHECK ("avgLatencyMs" >= 0)
);
CREATE UNIQUE INDEX IF NOT EXISTS "uptimeWindows_serviceId_window_index" ON "uptimeWindows" ("serviceId", "window");
