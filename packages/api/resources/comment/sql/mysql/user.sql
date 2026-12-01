CREATE TRIGGER IF NOT EXISTS `comments_delete_user_threads`
AFTER DELETE ON `users` FOR EACH ROW
  DELETE FROM `comments`
  -- Use the resource index, then check the exact alias under any column collation.
  WHERE `resourceType` IN ('user', 'users') AND `resourceId` = OLD.`id`
    AND CAST(`resourceType` AS BINARY) IN ('user', 'users');

CREATE TRIGGER IF NOT EXISTS `comments_clear_deleted_author`
AFTER DELETE ON `users` FOR EACH ROW
  UPDATE `comments` SET `userId` = NULL WHERE `userId` = OLD.`id`;
