CREATE OR REPLACE FUNCTION delete_user_comment_threads() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM "comments"
  WHERE "resourceType" IN ('user', 'users') AND "resourceId" = OLD."id"::text;

  -- Both the native TEXT account key and a TypeScript UUID account key are supported.
  UPDATE "comments" SET "userId" = NULL
  WHERE "userId" = CASE WHEN OLD."id"::text ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
                        THEN OLD."id"::text::uuid END;
  RETURN OLD;
END;
$$;

CREATE OR REPLACE TRIGGER "delete_user_comment_threads"
AFTER DELETE ON "users" FOR EACH ROW EXECUTE FUNCTION delete_user_comment_threads();
