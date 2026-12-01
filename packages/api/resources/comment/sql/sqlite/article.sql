CREATE TRIGGER IF NOT EXISTS "delete_article_comment_threads"
AFTER DELETE ON "articles" FOR EACH ROW
BEGIN
  DELETE FROM "comments"
  WHERE "resourceType" IN ('article', 'articles') AND "resourceId" = OLD."id";
END;
