# frozen_string_literal: true

module Molecule
  module Resources
    module Domain
      module Firmware
        FW_TABLE = 'firmware_versions'
        ROLLOUT_TABLE = 'firmware_rollouts'
        TASK_TABLE = 'firmware_update_tasks'
        DEVICE_TABLE = 'iot_devices'
        COMMAND_TABLE = 'device_commands'

        FIRMWARE_STATUSES = %w[draft published deprecated].freeze
        ROLLOUT_STRATEGIES = %w[immediate canary gradual].freeze
        ROLLOUT_STATUSES = %w[pending active completed failed canceled].freeze
        TASK_STATUSES = %w[pending in_progress completed failed].freeze

        SCHEMA_SQL = <<~SQL
          CREATE TABLE IF NOT EXISTS firmware_versions (
            id            UUID PRIMARY KEY NOT NULL DEFAULT gen_random_uuid(),
            owner_id      UUID NOT NULL,
            version       TEXT NOT NULL,
            device_type   TEXT NOT NULL,
            release_notes TEXT NOT NULL DEFAULT '',
            download_url  TEXT,
            checksum      TEXT,
            file_size     BIGINT NOT NULL DEFAULT 0 CHECK (file_size >= 0),
            status        TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'deprecated')),
            released_at   TIMESTAMPTZ,
            created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
          );

          CREATE INDEX IF NOT EXISTS idx_firmware_versions_owner_status
            ON firmware_versions (owner_id, status);
          CREATE INDEX IF NOT EXISTS idx_firmware_versions_owner_device_type
            ON firmware_versions (owner_id, device_type);

          CREATE TABLE IF NOT EXISTS firmware_rollouts (
            id                UUID PRIMARY KEY NOT NULL DEFAULT gen_random_uuid(),
            owner_id          UUID NOT NULL,
            firmware_id       UUID NOT NULL REFERENCES firmware_versions (id),
            fleet_id          UUID,
            device_ids        JSONB NOT NULL DEFAULT '[]'::jsonb,
            strategy          TEXT NOT NULL DEFAULT 'immediate' CHECK (strategy IN ('immediate', 'canary', 'gradual')),
            status            TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('pending', 'active', 'completed', 'failed', 'canceled')),
            target_count      INTEGER NOT NULL DEFAULT 0 CHECK (target_count >= 0),
            completed_count   INTEGER NOT NULL DEFAULT 0 CHECK (completed_count >= 0),
            failed_count      INTEGER NOT NULL DEFAULT 0 CHECK (failed_count >= 0),
            progress_percent  INTEGER NOT NULL DEFAULT 0 CHECK (progress_percent BETWEEN 0 AND 100),
            created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
          );

          CREATE INDEX IF NOT EXISTS idx_firmware_rollouts_owner_status
            ON firmware_rollouts (owner_id, status);
          CREATE INDEX IF NOT EXISTS idx_firmware_rollouts_firmware
            ON firmware_rollouts (firmware_id);

          CREATE TABLE IF NOT EXISTS firmware_update_tasks (
            id            UUID PRIMARY KEY NOT NULL DEFAULT gen_random_uuid(),
            rollout_id    UUID NOT NULL REFERENCES firmware_rollouts (id),
            firmware_id   UUID NOT NULL REFERENCES firmware_versions (id),
            device_id     UUID NOT NULL,
            status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'in_progress', 'completed', 'failed')),
            error_message TEXT,
            completed_at  TIMESTAMPTZ,
            created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
          );

          CREATE INDEX IF NOT EXISTS idx_firmware_tasks_rollout_device
            ON firmware_update_tasks (rollout_id, device_id);
          CREATE INDEX IF NOT EXISTS idx_firmware_tasks_firmware
            ON firmware_update_tasks (firmware_id);
          CREATE INDEX IF NOT EXISTS idx_firmware_tasks_device
            ON firmware_update_tasks (device_id);
        SQL

        COMPANION_SQL = <<~SQL
          CREATE TABLE IF NOT EXISTS iot_devices (
            id               UUID PRIMARY KEY NOT NULL DEFAULT gen_random_uuid(),
            owner_id         UUID NOT NULL,
            firmware_version TEXT,
            updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
          );

          CREATE TABLE IF NOT EXISTS fleets (
            id       UUID PRIMARY KEY NOT NULL DEFAULT gen_random_uuid(),
            owner_id UUID NOT NULL,
            name     TEXT NOT NULL
          );

          CREATE TABLE IF NOT EXISTS fleet_memberships (
            id        UUID PRIMARY KEY NOT NULL DEFAULT gen_random_uuid(),
            fleet_id  UUID NOT NULL,
            device_id UUID NOT NULL
          );

          CREATE TABLE IF NOT EXISTS device_commands (
            id              UUID PRIMARY KEY NOT NULL DEFAULT gen_random_uuid(),
            device_id       UUID NOT NULL,
            command_type    TEXT NOT NULL,
            payload         JSONB NOT NULL DEFAULT '{}'::jsonb,
            priority        TEXT NOT NULL DEFAULT 'normal',
            status          TEXT NOT NULL DEFAULT 'pending',
            result          JSONB,
            error_message   TEXT,
            acknowledged_at TIMESTAMPTZ,
            completed_at    TIMESTAMPTZ,
            created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
          );
        SQL
      end
    end
  end
end
