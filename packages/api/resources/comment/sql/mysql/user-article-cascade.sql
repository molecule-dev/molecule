-- Install only when articles.authorId references users.id ON DELETE CASCADE.
-- InnoDB skips article DELETE triggers during the foreign-key cascade.
CREATE TRIGGER IF NOT EXISTS `comments_delete_cascading_article_threads`
BEFORE DELETE ON `users` FOR EACH ROW
  DELETE FROM `comments`
  WHERE `resourceType` IN ('article', 'articles')
    AND CAST(`resourceType` AS BINARY) IN ('article', 'articles')
    AND `resourceId` IN (SELECT `id` FROM `articles` WHERE `authorId` = OLD.`id`);
