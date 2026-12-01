CREATE TRIGGER IF NOT EXISTS `comments_delete_article_threads`
AFTER DELETE ON `articles` FOR EACH ROW
  DELETE FROM `comments`
  -- Use the resource index, then check the exact alias under any column collation.
  WHERE `resourceType` IN ('article', 'articles') AND `resourceId` = OLD.`id`
    AND CAST(`resourceType` AS BINARY) IN ('article', 'articles');
