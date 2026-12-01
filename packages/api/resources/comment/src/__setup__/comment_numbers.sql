-- Sequential integer numbers for comments, for APIs whose clients address a
-- comment by an integer id instead of its internal UUID.
-- createComment() / createNumberedComment() write this row with the comment;
-- numberComment(id) numbers a row that was inserted without them. The comment
-- keeps its UUID either way.
-- INT is PostgreSQL's 32-bit integer and avoids SQLite's INTEGER PRIMARY KEY
-- rowid alias, which assigns a different number when the insert supplies NULL.
CREATE TABLE IF NOT EXISTS "comment_numbers" (
  "number" INT PRIMARY KEY NOT NULL CHECK ("number" > 0),
  "commentId" UUID NOT NULL UNIQUE REFERENCES "comments"("id") ON DELETE CASCADE
);
