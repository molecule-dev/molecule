# frozen_string_literal: true

module Molecule
  module Resources
    module Domain
      module JournalEntry
        TABLE = 'journal_entries'
        MOOD_TABLE = 'mood_entries'
        MOOD_VALUES = %w[radiant good neutral low struggling].freeze
        SCORE_BY_LEVEL = { 'radiant' => 5, 'good' => 4, 'neutral' => 3, 'low' => 2, 'struggling' => 1 }.freeze
        LEVEL_BY_INDEX = %w[struggling low neutral good radiant].freeze

        SCHEMA_SQL = <<~SQL
          CREATE TABLE IF NOT EXISTS journal_entries (
            id            UUID PRIMARY KEY NOT NULL DEFAULT gen_random_uuid(),
            user_id       UUID NOT NULL,
            written_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            title         TEXT,
            body          TEXT,
            body_encrypted TEXT,
            body_iv       TEXT,
            mood_id       UUID,
            prompt_id     UUID,
            activity_ids  JSONB NOT NULL DEFAULT '[]'::jsonb,
            tags          JSONB NOT NULL DEFAULT '[]'::jsonb,
            word_count    INTEGER NOT NULL DEFAULT 0 CHECK (word_count >= 0),
            ai_summary    TEXT,
            ai_themes     JSONB,
            is_private    BOOLEAN NOT NULL DEFAULT TRUE,
            created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at    TIMESTAMPTZ
          );

          CREATE INDEX IF NOT EXISTS idx_journal_entries_user_written
            ON journal_entries (user_id, written_at DESC);

          CREATE TABLE IF NOT EXISTS mood_entries (
            id              UUID PRIMARY KEY NOT NULL DEFAULT gen_random_uuid(),
            user_id         UUID NOT NULL,
            recorded_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            score           INTEGER NOT NULL CHECK (score BETWEEN 1 AND 5),
            energy          INTEGER,
            anxiety         INTEGER,
            label           TEXT,
            activities      JSONB NOT NULL DEFAULT '[]'::jsonb,
            notes           TEXT,
            journal_entry_id UUID,
            created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
          );

          CREATE INDEX IF NOT EXISTS idx_mood_entries_user_recorded
            ON mood_entries (user_id, recorded_at DESC);
        SQL

        # Mood score mapping helpers matching journal-entry/src/types.ts.
        module MoodHelpers
          module_function

          def level_by_score(score)
            val = score.nil? ? 3.0 : score.to_f
            idx = (val + 0.5).floor.clamp(1, 5)
            LEVEL_BY_INDEX[idx - 1]
          end

          def normalize_score(score)
            return 0.5 if score.nil?

            Support.js_num(((score.to_f - 1.0) / 4.0).clamp(0.0, 1.0))
          end
        end
      end
    end
  end
end
