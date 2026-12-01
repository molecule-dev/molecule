CREATE OR REPLACE FUNCTION delete_article_comment_threads() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM "comments"
  WHERE "resourceType" IN ('article', 'articles') AND "resourceId" = OLD."id"::text;
  RETURN OLD;
END;
$$;

CREATE OR REPLACE TRIGGER "delete_article_comment_threads"
AFTER DELETE ON "articles" FOR EACH ROW EXECUTE FUNCTION delete_article_comment_threads();
