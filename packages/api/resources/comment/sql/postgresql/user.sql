CREATE OR REPLACE FUNCTION delete_user_comment_threads() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM "comments"
  WHERE "resourceType" IN ('user', 'users') AND "resourceId" = OLD."id"::text;

  UPDATE "comments" SET "userId" = NULL WHERE "userId" = OLD."id";
  RETURN OLD;
END;
$$;

CREATE OR REPLACE TRIGGER "delete_user_comment_threads"
AFTER DELETE ON "users" FOR EACH ROW EXECUTE FUNCTION delete_user_comment_threads();
