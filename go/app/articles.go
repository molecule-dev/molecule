package app

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/infrastructure/resource"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/article"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

func articleSchema(pool database.Pool) []string {
	idDefault := generatedUUIDDefault(pool)
	return []string{
		`CREATE TABLE IF NOT EXISTS "articles" (
		"id" UUID PRIMARY KEY` + idDefault + ` NOT NULL, "slug" VARCHAR(255) NOT NULL UNIQUE,
		"title" VARCHAR(300) NOT NULL, "description" TEXT NOT NULL DEFAULT '', "body" TEXT NOT NULL,
		"tagList" TEXT NOT NULL DEFAULT '[]', "authorId" UUID NOT NULL,
		"status" VARCHAR(20) NOT NULL DEFAULT 'draft' CHECK ("status" IN ('draft', 'published')),
		"publishedAt" TIMESTAMPTZ, "metadata" TEXT NOT NULL DEFAULT '{}',
		"createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
	)`,
		`CREATE TABLE IF NOT EXISTS "article_tags" (
		"id" UUID PRIMARY KEY` + idDefault + ` NOT NULL, "articleId" UUID NOT NULL REFERENCES "articles" ("id") ON DELETE CASCADE,
		"tag" VARCHAR(100) NOT NULL, "position" INTEGER NOT NULL DEFAULT 0 CHECK ("position" >= 0), "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
		UNIQUE ("articleId", "tag")
	)`,
		`CREATE TABLE IF NOT EXISTS "article_write_lock" ("id" TEXT PRIMARY KEY NOT NULL)`,
		`INSERT INTO "article_write_lock" ("id") VALUES ('articles') ON CONFLICT DO NOTHING`,
		`CREATE INDEX IF NOT EXISTS "idx_articles_author" ON "articles" ("authorId", "updatedAt" DESC)`,
		`CREATE INDEX IF NOT EXISTS "idx_articles_created" ON "articles" ("createdAt")`,
		`CREATE INDEX IF NOT EXISTS "idx_article_tags_tag_article" ON "article_tags" ("tag", "articleId")`,
	}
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

type articleOperation func(http.ResponseWriter, *http.Request, identity) *resource.Response

func (h handlers) mountArticles(r chi.Router, resources map[Resource]bool) {
	serve := func(w http.ResponseWriter, r *http.Request, viewer identity, op articleOperation, options resource.HandlerOptions) {
		if options.MapRequest != nil && r.Body != nil {
			r = r.Clone(r.Context())
			r.Body = http.MaxBytesReader(w, r.Body, httpmiddleware.MaxJSONBodyBytes)
		}
		handler := resource.AdaptHandler(func(mapped *http.Request) (*resource.Response, error) {
			return op(w, mapped, viewer), nil
		}, options)
		response, err := handler(r)
		if err == nil && response != nil {
			err = writeArticleResponse(w, r, response)
			if err == nil {
				return
			}
		}
		httpmiddleware.WriteError(w, http.StatusInternalServerError, "resource.error.unknownError", "Something went wrong.")
	}
	require := func(op articleOperation) http.HandlerFunc {
		admitted := func(w http.ResponseWriter, r *http.Request, viewer identity) {
			serve(w, r, viewer, op, h.articleWire)
		}
		return func(w http.ResponseWriter, r *http.Request) {
			h.auth.requireWithError(admitted, func(w http.ResponseWriter) {
				serve(w, r, identity{}, func(w http.ResponseWriter, _ *http.Request, _ identity) *resource.Response {
					return articleError(w, http.StatusUnauthorized, "resource.error.unauthorized", "Unauthorized.")
				}, resource.HandlerOptions{MapResponse: h.articleWire.MapResponse})
			})(w, r)
		}
	}
	public := func(op articleOperation, personalized bool) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			var viewer identity
			if personalized {
				viewer, _ = h.auth.authenticate(r)
			}
			w.Header().Set("Cache-Control", "no-store")
			serve(w, r, viewer, op, h.articleWire)
		}
	}
	r.Post("/articles", require(h.createArticle))
	r.Get("/articles", public(h.listArticles, true))
	if resources[ResourceFollow] {
		r.Get("/articles/feed", require(h.articleFeed))
	}
	r.Get("/articles/tags", public(h.articleTags, false))
	r.Get("/articles/{slug}", public(h.readArticle, true))
	r.Put("/articles/{slug}", require(h.updateArticle))
	r.Delete("/articles/{slug}", require(h.deleteArticle))
	if resources[ResourceReaction] {
		r.Post("/articles/{slug}/favorite", require(h.favoriteArticle(true)))
		r.Delete("/articles/{slug}/favorite", require(h.favoriteArticle(false)))
	}
}

func writeArticleResponse(w http.ResponseWriter, r *http.Request, response *resource.Response) error {
	// Article handlers always use JSON for responses with a body, including
	// when a mapped projection returns a string.
	result := *response
	switch result.StatusCode {
	case http.StatusNoContent, http.StatusResetContent, http.StatusNotModified:
	default:
		if result.Body != nil {
			encoded, err := json.Marshal(result.Body)
			if err != nil {
				return err
			}
			result.Body = json.RawMessage(encoded)
		}
	}
	if w.Header().Get("Cache-Control") == "no-store" {
		result.Headers = result.Headers.Clone()
		if result.Headers == nil {
			result.Headers = make(http.Header)
		}
		for key := range result.Headers {
			if strings.EqualFold(key, "Cache-Control") {
				delete(result.Headers, key)
			}
		}
		result.Headers.Set("Cache-Control", "no-store")
	}
	return resource.WriteResponse(w, r, &result)
}

func (h handlers) createArticle(w http.ResponseWriter, r *http.Request, viewer identity) *resource.Response {
	in, failure := parseArticle(w, r, true)
	if failure != nil {
		return failure
	}
	result, err := h.articles.Create(r.Context(), viewer.UserID, in)
	return articleResponse(w, 201, result, err, "createFailed", "Failed to create article")
}

func (h handlers) listArticles(w http.ResponseWriter, r *http.Request, viewer identity) *resource.Response {
	q := r.URL.Query()
	author := articleQueryString(q, "authorId")
	if author == "" {
		author = articleQueryString(q, "author")
	}
	limit, offset := articlePaging(r)
	result, err := h.articles.List(r.Context(), article.Filter{ViewerID: viewer.UserID, AuthorID: author, FavoritedBy: articleQueryString(q, "favoritedBy"),
		Tag: articleQueryString(q, "tag"), Status: articleQueryString(q, "status"), Query: articleQueryString(q, "q"), Limit: limit, Offset: offset})
	return articleResponse(w, 200, result, err, "listFailed", "Failed to list articles")
}

func (h handlers) articleFeed(w http.ResponseWriter, r *http.Request, viewer identity) *resource.Response {
	limit, offset := articlePaging(r)
	result, err := h.articles.Feed(r.Context(), viewer.UserID, limit, offset)
	return articleResponse(w, 200, result, err, "feedFailed", "Failed to load the feed")
}

func (h handlers) articleTags(w http.ResponseWriter, r *http.Request, _ identity) *resource.Response {
	var cap *int
	if limit, ok := articleQueryInt(r.URL.Query(), "limit"); ok {
		cap = &limit
	}
	result, err := h.articles.Tags(r.Context(), cap)
	return articleResponse(w, 200, result, err, "tagsFailed", "Failed to list tags")
}

func (h handlers) readArticle(w http.ResponseWriter, r *http.Request, viewer identity) *resource.Response {
	result, err := h.articles.Read(r.Context(), chi.URLParam(r, "slug"), viewer.UserID)
	return articleResponse(w, 200, result, err, "readFailed", "Failed to load the article")
}

func (h handlers) updateArticle(w http.ResponseWriter, r *http.Request, viewer identity) *resource.Response {
	in, failure := parseArticle(w, r, false)
	if failure != nil {
		return failure
	}
	result, err := h.articles.Update(r.Context(), chi.URLParam(r, "slug"), viewer.UserID, in)
	return articleResponse(w, 200, result, err, "updateFailed", "Failed to update article")
}

func (h handlers) deleteArticle(w http.ResponseWriter, r *http.Request, viewer identity) *resource.Response {
	err := h.articles.Delete(r.Context(), chi.URLParam(r, "slug"), viewer.UserID)
	return articleResponse(w, 204, nil, err, "deleteFailed", "Failed to delete article")
}

func (h handlers) favoriteArticle(on bool) articleOperation {
	return func(w http.ResponseWriter, r *http.Request, viewer identity) *resource.Response {
		result, err := h.articles.SetFavorite(r.Context(), chi.URLParam(r, "slug"), viewer.UserID, on)
		return articleResponse(w, 200, result, err, "favoriteFailed", "Failed to update the favorite")
	}
}

func parseArticle(w http.ResponseWriter, r *http.Request, create bool) (article.Input, *resource.Response) {
	var raw json.RawMessage
	if failure := httpmiddleware.DecodeJSONValue(r, w, &raw); failure != nil {
		return article.Input{}, articleError(w, failure.StatusCode, failure.ErrorKey, failure.Error)
	}
	in, err := article.DecodeInput(raw, create)
	if err != nil {
		return article.Input{}, articleResponse(w, 400, nil, err, "", "")
	}
	return in, nil
}

func articlePaging(r *http.Request) (int, int) {
	query := r.URL.Query()
	limit, valid := articleQueryInt(query, "limit")
	if !valid {
		limit = 20
	}
	offset, _ := articleQueryInt(query, "offset")
	return max(1, limit), max(0, offset)
}

func articleQueryInt(values url.Values, key string) (int, bool) {
	items := values[key]
	if len(items) != 1 {
		return 0, false
	}
	return validation.QueryDecimalPrefixValue(items[0])
}

func articleQueryString(values url.Values, key string) string {
	if list := values[key]; len(list) == 1 {
		return strings.TrimFunc(list[0], validation.JavaScriptWhitespace)
	}
	return ""
}

func articleResponse(w http.ResponseWriter, status int, result any, err error, suffix, message string) *resource.Response {
	var invalid article.Invalid
	switch {
	case errors.As(err, &invalid):
		return &resource.Response{StatusCode: http.StatusBadRequest, Body: httpmiddleware.ErrorBody{ErrorKey: "article.error.validationFailed", Error: invalid.Error()}}
	case errors.Is(err, article.ErrNotFound):
		return articleError(w, http.StatusNotFound, "article.error.notFound", "Article not found")
	case errors.Is(err, article.ErrNotAuthor):
		return articleError(w, http.StatusForbidden, "article.error.notAuthor", "Only the author can change this article")
	case err != nil:
		return articleError(w, http.StatusInternalServerError, "article.error."+suffix, message)
	default:
		return &resource.Response{StatusCode: status, Body: result}
	}
}

func articleError(w http.ResponseWriter, status int, key, message string) *resource.Response {
	return &resource.Response{StatusCode: status, Body: httpmiddleware.ErrorBody{
		ErrorKey: key, Error: httpmiddleware.ErrorMessage(w, key, message),
	}}
}
