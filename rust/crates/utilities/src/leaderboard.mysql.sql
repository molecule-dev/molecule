CREATE TABLE IF NOT EXISTS `leaderboard_events` (
  `id` CHAR(36) PRIMARY KEY,
  `user_id` CHAR(36) NOT NULL,
  `metric` VARCHAR(64) NOT NULL,
  `value` DOUBLE NOT NULL,
  `scope_key` VARCHAR(128),
  `occurred_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  `createdAt` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  INDEX `idx_leaderboard_events_metric` (`metric`),
  INDEX `idx_leaderboard_events_user` (`user_id`),
  INDEX `idx_leaderboard_events_metric_occurred_at` (`metric`, `occurred_at`),
  INDEX `idx_leaderboard_events_scope` (`metric`, `scope_key`, `occurred_at`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `leaderboard_rollups` (
  `id` CHAR(36) PRIMARY KEY,
  `metric` VARCHAR(64) NOT NULL,
  `window_kind` VARCHAR(16) NOT NULL,
  `window_start` DATETIME(6) NOT NULL,
  `window_end` DATETIME(6) NOT NULL,
  `scope_key` VARCHAR(128),
  `user_id` CHAR(36) NOT NULL,
  `score` DOUBLE NOT NULL DEFAULT 0,
  `rank` INTEGER NOT NULL DEFAULT 0,
  `createdAt` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  `updatedAt` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  UNIQUE (`metric`, `window_kind`, `window_start`, `scope_key`, `user_id`),
  INDEX `idx_leaderboard_rollups_lookup` (`metric`, `window_kind`, `window_start`, `scope_key`, `rank`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin;
