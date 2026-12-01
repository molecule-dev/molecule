CREATE TRIGGER IF NOT EXISTS "delete_user_comment_threads"
AFTER DELETE ON "users" FOR EACH ROW
BEGIN
  DELETE FROM "comments"
  WHERE "resourceType" IN ('user', 'users') AND "resourceId" = OLD."id";

  UPDATE "comments" SET "userId" = NULL WHERE "userId" = OLD."id";
END;
