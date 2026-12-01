-- @molecule/api-resource-firmware — schema setup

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
