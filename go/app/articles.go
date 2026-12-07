package app

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/infrastructure/resource"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/article"
)

var articleSchema = []string{
	`CREATE TABLE IF NOT EXISTS "articles" (
		"id" UUID PRIMARY KEY NOT NULL, "slug" VARCHAR(255) NOT NULL UNIQUE,
		"title" VARCHAR(300) NOT NULL, "description" TEXT NOT NULL DEFAULT '', "body" TEXT NOT NULL,
		"tagList" TEXT NOT NULL DEFAULT '[]', "authorId" UUID NOT NULL,
		"status" VARCHAR(20) NOT NULL DEFAULT 'draft' CHECK ("status" IN ('draft', 'published')),
		"publishedAt" TIMESTAMPTZ, "metadata" TEXT NOT NULL DEFAULT '{}',
		"createdAt" TIMESTAMPTZ NOT NULL, "updatedAt" TIMESTAMPTZ NOT NULL
	)`,
	`CREATE TABLE IF NOT EXISTS "article_tags" (
		"id" UUID PRIMARY KEY NOT NULL, "articleId" UUID NOT NULL REFERENCES "articles" ("id") ON DELETE CASCADE,
		"tag" VARCHAR(100) NOT NULL, "position" INTEGER NOT NULL DEFAULT 0 CHECK ("position" >= 0), "createdAt" TIMESTAMPTZ NOT NULL,
		UNIQUE ("articleId", "tag")
	)`,
	`CREATE TABLE IF NOT EXISTS "article_write_lock" ("id" TEXT PRIMARY KEY NOT NULL)`,
	`INSERT INTO "article_write_lock" ("id") VALUES ('articles') ON CONFLICT DO NOTHING`,
	`CREATE INDEX IF NOT EXISTS "idx_articles_author" ON "articles" ("authorId", "updatedAt" DESC)`,
	`CREATE INDEX IF NOT EXISTS "idx_articles_created" ON "articles" ("createdAt")`,
	`CREATE INDEX IF NOT EXISTS "idx_article_tags_tag_article" ON "article_tags" ("tag", "articleId")`,
}

func migrateArticles(ctx context.Context, tx database.Transaction, selected map[Resource]bool, access map[string]resource.AccessPolicy) error {
	type column struct{ name, add string }
	for _, group := range []struct {
		table   string
		query   string
		columns []column
	}{
		{"articles", `SELECT * FROM "articles" WHERE 1 = 0`, []column{
			{"status", `ALTER TABLE "articles" ADD COLUMN "status" VARCHAR(20) NOT NULL DEFAULT 'published' CHECK ("status" IN ('draft', 'published'))`},
			{"publishedAt", `ALTER TABLE "articles" ADD COLUMN "publishedAt" TIMESTAMPTZ`},
			{"metadata", `ALTER TABLE "articles" ADD COLUMN "metadata" TEXT NOT NULL DEFAULT '{}'`},
		}},
		{"article_tags", `SELECT * FROM "article_tags" WHERE 1 = 0`, []column{
			{"position", `ALTER TABLE "article_tags" ADD COLUMN "position" INTEGER NOT NULL DEFAULT 0 CHECK ("position" >= 0)`},
		}},
	} {
		columns, err := schemaColumns(ctx, tx, group.table, group.query)
		if err != nil {
			return err
		}
		exists := make(map[string]bool, len(columns))
		for _, name := range columns {
			exists[name] = true
		}
		for _, column := range group.columns {
			if !exists[column.name] {
				if _, err := tx.Exec(ctx, column.add); err != nil {
					return err
				}
			}
		}
	}
	if _, err := tx.Exec(ctx, `CREATE INDEX IF NOT EXISTS "idx_articles_status_published" ON "articles" ("status", "publishedAt" DESC, "createdAt" DESC)`); err != nil {
		return err
	}
	kinds := [2]string{"article", "articles"}
	for index, kind := range kinds {
		if _, supplied := access[kind]; supplied {
			kinds[index] = ""
		}
	}
	if selected[ResourceComment] {
		if _, err := tx.Exec(ctx, `UPDATE "comments" AS c SET "resourceId" = CAST(a."id" AS TEXT)
			FROM "articles" AS a WHERE c."resourceType" IN ($1, $2) AND c."resourceType" <> '' AND c."resourceId" = a."slug"
			AND NOT EXISTS (SELECT 1 FROM "articles" AS target WHERE CAST(target."id" AS TEXT) = c."resourceId")`, kinds[0], kinds[1]); err != nil {
			return err
		}
	}
	if !selected[ResourceReaction] {
		return nil
	}
	if _, err := tx.Exec(ctx, `DELETE FROM "reactions" AS legacy WHERE legacy."resourceType" IN ($1, $2) AND legacy."resourceType" <> ''
		AND NOT EXISTS (SELECT 1 FROM "articles" AS target WHERE CAST(target."id" AS TEXT) = legacy."resourceId")
		AND EXISTS (SELECT 1 FROM "articles" AS a JOIN "reactions" AS stable ON CAST(a."id" AS TEXT) = stable."resourceId"
			WHERE a."slug" = legacy."resourceId" AND stable."resourceType" = legacy."resourceType"
			AND stable."userId" = legacy."userId" AND stable."type" = legacy."type")`, kinds[0], kinds[1]); err != nil {
		return err
	}
	_, err := tx.Exec(ctx, `UPDATE "reactions" AS r SET "resourceId" = CAST(a."id" AS TEXT)
		FROM "articles" AS a WHERE r."resourceType" IN ($1, $2) AND r."resourceType" <> '' AND r."resourceId" = a."slug"
		AND NOT EXISTS (SELECT 1 FROM "articles" AS target WHERE CAST(target."id" AS TEXT) = r."resourceId")`, kinds[0], kinds[1])
	return err
}

func (h handlers) mountArticles(r chi.Router, resources map[Resource]bool) {
	require := func(next authenticatedHandler) http.HandlerFunc {
		return h.auth.requireWithError(next, func(w http.ResponseWriter) {
			httpmiddleware.WriteError(w, 401, "resource.error.unauthorized", "Unauthorized.")
		})
	}
	r.Post("/articles", require(h.createArticle))
	r.Get("/articles", h.listArticles)
	if resources[ResourceFollow] {
		r.Get("/articles/feed", require(h.articleFeed))
	}
	r.Get("/articles/tags", h.articleTags)
	r.Get("/articles/{slug}", h.readArticle)
	r.Put("/articles/{slug}", require(h.updateArticle))
	r.Delete("/articles/{slug}", require(h.deleteArticle))
	if resources[ResourceReaction] {
		r.Post("/articles/{slug}/favorite", require(h.favoriteArticle))
		r.Delete("/articles/{slug}/favorite", require(h.favoriteArticle))
	}
}

func (h handlers) createArticle(w http.ResponseWriter, r *http.Request, viewer identity) {
	in, ok := parseArticle(w, r, true)
	if !ok {
		return
	}
	result, err := h.articles.Create(r.Context(), viewer.UserID, in)
	articleResponse(w, 201, result, err, "createFailed", "Failed to create article")
}

func (h handlers) listArticles(w http.ResponseWriter, r *http.Request) {
	viewer, _ := h.auth.authenticate(r)
	w.Header().Set("Cache-Control", "no-store")
	q := r.URL.Query()
	author := strings.TrimSpace(q.Get("authorId"))
	if author == "" {
		author = strings.TrimSpace(q.Get("author"))
	}
	limit, offset := articlePaging(r)
	result, err := h.articles.List(r.Context(), article.Filter{ViewerID: viewer.UserID, AuthorID: author, FavoritedBy: strings.TrimSpace(q.Get("favoritedBy")),
		Tag: strings.TrimSpace(q.Get("tag")), Status: strings.TrimSpace(q.Get("status")), Query: q.Get("q"), Limit: limit, Offset: offset})
	articleResponse(w, 200, result, err, "listFailed", "Failed to list articles")
}

func (h handlers) articleFeed(w http.ResponseWriter, r *http.Request, viewer identity) {
	w.Header().Set("Cache-Control", "no-store")
	limit, offset := articlePaging(r)
	result, err := h.articles.Feed(r.Context(), viewer.UserID, limit, offset)
	articleResponse(w, 200, result, err, "feedFailed", "Failed to load the feed")
}

func (h handlers) articleTags(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	var cap *int
	if limit, err := strconv.Atoi(strings.TrimSpace(r.URL.Query().Get("limit"))); err == nil {
		cap = &limit
	}
	result, err := h.articles.Tags(r.Context(), cap)
	articleResponse(w, 200, result, err, "tagsFailed", "Failed to list tags")
}

func (h handlers) readArticle(w http.ResponseWriter, r *http.Request) {
	viewer, _ := h.auth.authenticate(r)
	w.Header().Set("Cache-Control", "no-store")
	result, err := h.articles.Read(r.Context(), chi.URLParam(r, "slug"), viewer.UserID)
	articleResponse(w, 200, result, err, "readFailed", "Failed to load the article")
}

func (h handlers) updateArticle(w http.ResponseWriter, r *http.Request, viewer identity) {
	in, ok := parseArticle(w, r, false)
	if !ok {
		return
	}
	result, err := h.articles.Update(r.Context(), chi.URLParam(r, "slug"), viewer.UserID, in)
	articleResponse(w, 200, result, err, "updateFailed", "Failed to update article")
}

func (h handlers) deleteArticle(w http.ResponseWriter, r *http.Request, viewer identity) {
	err := h.articles.Delete(r.Context(), chi.URLParam(r, "slug"), viewer.UserID)
	articleResponse(w, 204, nil, err, "deleteFailed", "Failed to delete article")
}

func (h handlers) favoriteArticle(w http.ResponseWriter, r *http.Request, viewer identity) {
	result, err := h.articles.SetFavorite(r.Context(), chi.URLParam(r, "slug"), viewer.UserID, r.Method == http.MethodPost)
	articleResponse(w, 200, result, err, "favoriteFailed", "Failed to update the favorite")
}

func parseArticle(w http.ResponseWriter, r *http.Request, create bool) (article.Input, bool) {
	var fields map[string]json.RawMessage
	var in article.Input
	if !httpmiddleware.ParseJSON(r, w, &fields) {
		return in, false
	}
	if create {
		delete(fields, "preserveSlug")
	}
	for _, field := range []struct {
		name   string
		target any
	}{
		{"title", &in.Title}, {"description", &in.Description}, {"body", &in.Body}, {"tagList", &in.TagList},
		{"status", &in.Status}, {"metadata", &in.Metadata}, {"preserveSlug", &in.PreserveSlug},
	} {
		if value, ok := fields[field.name]; ok && (string(value) == "null" || json.Unmarshal(value, field.target) != nil) {
			articleResponse(w, 400, nil, article.Invalid(field.name+": Invalid input"), "", "")
			return in, false
		}
	}
	return in, true
}

func articlePaging(r *http.Request) (int, int) {
	query := r.URL.Query()
	limit, err := strconv.Atoi(strings.TrimSpace(query.Get("limit")))
	if err != nil {
		limit = 20
	}
	offset, _ := strconv.Atoi(strings.TrimSpace(query.Get("offset")))
	return max(1, limit), max(0, offset)
}

func articleResponse(w http.ResponseWriter, status int, result any, err error, suffix, message string) {
	var invalid article.Invalid
	switch {
	case errors.As(err, &invalid):
		httpmiddleware.WriteJSON(w, 400, httpmiddleware.ErrorBody{ErrorKey: "article.error.validationFailed", Error: invalid.Error()})
	case errors.Is(err, article.ErrNotFound):
		httpmiddleware.WriteError(w, 404, "article.error.notFound", "Article not found")
	case errors.Is(err, article.ErrNotAuthor):
		httpmiddleware.WriteError(w, 403, "article.error.notAuthor", "Only the author can change this article")
	case err != nil:
		httpmiddleware.WriteError(w, 500, "article.error."+suffix, message)
	case status == 204:
		w.WriteHeader(status)
	default:
		httpmiddleware.WriteJSON(w, status, result)
	}
}
