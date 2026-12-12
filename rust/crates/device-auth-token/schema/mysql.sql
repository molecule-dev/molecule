CREATE TABLE IF NOT EXISTS `device_auth_tokens` (
  `id` CHAR(36) PRIMARY KEY NOT NULL DEFAULT (UUID()),
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  `device_id` CHAR(36) NOT NULL,
  `hashed_token` CHAR(64) CHARACTER SET ascii COLLATE ascii_bin UNIQUE NOT NULL,
  `masked` TEXT NOT NULL,
  `scopes` JSON NOT NULL DEFAULT (JSON_ARRAY()),
  `last_used_at` DATETIME(6),
  `last_used_ip` TEXT,
  `expires_at` DATETIME(6),
  `revoked_at` DATETIME(6),
  `version` INTEGER NOT NULL DEFAULT 1,
  INDEX `device_auth_tokens_device_created_index` (`device_id`, `created_at` DESC),
  INDEX `device_auth_tokens_revokedAt_index` (`revoked_at`),
  INDEX `device_auth_tokens_expiresAt_index` (`expires_at`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin;
