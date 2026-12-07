CREATE TABLE IF NOT EXISTS journal_entries (
  id UUID PRIMARY KEY NOT NULL,
  user_id UUID NOT NULL,
  written_at TIMESTAMPTZ NOT NULL,
  title TEXT,
  body TEXT,
  body_encrypted TEXT,
  body_iv TEXT,
  mood_id UUID,
  prompt_id UUID,
  activity_ids JSONB NOT NULL DEFAULT '[]',
  tags JSONB NOT NULL DEFAULT '[]',
  word_count INTEGER NOT NULL DEFAULT 0 CHECK (word_count >= 0),
  ai_summary TEXT,
  ai_themes JSONB,
  is_private BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_journal_entries_user_written
  ON journal_entries (user_id, written_at DESC);

CREATE TABLE IF NOT EXISTS mood_entries (
  id UUID PRIMARY KEY NOT NULL,
  user_id UUID NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL,
  score INTEGER NOT NULL CHECK (score BETWEEN 1 AND 5),
  energy INTEGER,
  anxiety INTEGER,
  label TEXT,
  activities JSONB NOT NULL DEFAULT '[]',
  notes TEXT,
  journal_entry_id UUID,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mood_entries_user_recorded
  ON mood_entries (user_id, recorded_at DESC);
