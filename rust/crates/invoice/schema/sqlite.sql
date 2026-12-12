CREATE TABLE IF NOT EXISTS "invoices" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "user_id" TEXT NOT NULL,
  "client_id" TEXT NOT NULL,
  "number" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'draft'
    CHECK ("status" IN ('draft', 'sent', 'partial', 'paid', 'overdue', 'void')),
  "items" TEXT NOT NULL DEFAULT '[]',
  "subtotal" REAL NOT NULL DEFAULT 0,
  "tax_rate" REAL NOT NULL DEFAULT 0 CHECK ("tax_rate" BETWEEN 0 AND 100),
  "tax_amount" REAL NOT NULL DEFAULT 0,
  "total" REAL NOT NULL DEFAULT 0,
  "amount_paid" REAL NOT NULL DEFAULT 0 CHECK ("amount_paid" >= 0),
  "currency" TEXT NOT NULL DEFAULT 'USD',
  "issue_date" TEXT NOT NULL DEFAULT CURRENT_DATE,
  "due_date" TEXT,
  "paid_at" TEXT,
  "notes" TEXT,
  "created_at" TEXT NOT NULL DEFAULT (STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'NOW')),
  "updated_at" TEXT NOT NULL DEFAULT (STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'NOW'))
);

CREATE INDEX IF NOT EXISTS "invoices_user_id_index" ON "invoices" ("user_id");
CREATE INDEX IF NOT EXISTS "invoices_client_id_index" ON "invoices" ("client_id");
CREATE INDEX IF NOT EXISTS "invoices_status_index" ON "invoices" ("status");
CREATE INDEX IF NOT EXISTS "invoices_issue_date_index" ON "invoices" ("issue_date");
