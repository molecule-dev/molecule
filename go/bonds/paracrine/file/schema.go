package file

// The schema and file name match the published TypeScript store so the
// two runtimes can open the same directory concurrently.
const schema = `
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  sender TEXT NOT NULL,
  recipient TEXT NOT NULL,
  subject TEXT,
  body TEXT NOT NULL,
  sent_at TEXT NOT NULL,
  sent_ms INTEGER NOT NULL,
  thread_id TEXT
);
CREATE INDEX IF NOT EXISTS messages_recipient_sent ON messages(recipient, sent_ms, id);
CREATE TABLE IF NOT EXISTS recipients (id TEXT PRIMARY KEY, registered_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS deliveries (
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  recipient TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending', 'claimed', 'acknowledged')),
  claim_token TEXT,
  claimed_at INTEGER,
  sent_ms INTEGER NOT NULL DEFAULT 0,
  selection_group INTEGER NOT NULL DEFAULT 0,
  emission_count INTEGER NOT NULL DEFAULT 0,
  last_emitted_at INTEGER,
  PRIMARY KEY(message_id, recipient)
);
CREATE TABLE IF NOT EXISTS migration (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS legacy_unreadable (path TEXT PRIMARY KEY, original_path TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS receipts (
  message_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('read', 'delivery')),
  recipient TEXT NOT NULL,
  at TEXT NOT NULL,
  legacy INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(message_id, kind, recipient)
);
CREATE INDEX IF NOT EXISTS deliveries_pending_selection
  ON deliveries(recipient, selection_group, sent_ms, message_id) WHERE state = 'pending';
CREATE INDEX IF NOT EXISTS deliveries_stale_selection
  ON deliveries(recipient, selection_group, sent_ms, message_id, claimed_at) WHERE state = 'claimed';
PRAGMA user_version = 1;
`
