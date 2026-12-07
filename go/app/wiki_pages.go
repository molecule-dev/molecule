package app

import (
	"errors"
	"net/http"
	"unicode/utf16"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/wikipage"
)

var wikiPageSchema = []string{
	`CREATE TABLE IF NOT EXISTS "wiki_spaces" (
		"id" UUID PRIMARY KEY NOT NULL, "owner_id" UUID NOT NULL, "name" VARCHAR(255) NOT NULL,
		"slug" VARCHAR(120) NOT NULL UNIQUE, "is_public" BOOLEAN NOT NULL DEFAULT FALSE,
		"visibility" VARCHAR(20) NOT NULL DEFAULT 'private', "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
		"updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
	)`,
	`CREATE INDEX IF NOT EXISTS "wiki_spaces_owner_id_index" ON "wiki_spaces" ("owner_id")`,
	`CREATE TABLE IF NOT EXISTS "wiki_pages" (
		"id" UUID PRIMARY KEY NOT NULL, "space_id" UUID NOT NULL REFERENCES "wiki_spaces" ("id") ON DELETE CASCADE,
		"parent_id" UUID CHECK ("parent_id" <> "id"), "slug" VARCHAR(120) NOT NULL, "title" VARCHAR(255) NOT NULL,
		"body" TEXT NOT NULL DEFAULT '', "position" INTEGER NOT NULL DEFAULT 0, "is_published" BOOLEAN NOT NULL DEFAULT FALSE,
		"created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP, "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
		UNIQUE ("space_id", "slug"), UNIQUE ("space_id", "id"),
		FOREIGN KEY ("space_id", "parent_id") REFERENCES "wiki_pages" ("space_id", "id") ON DELETE CASCADE
	)`,
	`CREATE INDEX IF NOT EXISTS "wiki_pages_parent_id_index" ON "wiki_pages" ("parent_id", "space_id")`,
	`CREATE INDEX IF NOT EXISTS "wiki_pages_position_index" ON "wiki_pages" ("space_id", "position")`,
}

func (h handlers) mountWikiPages(r chi.Router) {
	require := func(next authenticatedHandler) http.HandlerFunc {
		return h.auth.requireWithError(next, func(w http.ResponseWriter) {
			wikiError(w, 401, "resource.error.unauthorized", "Unauthorized.")
		})
	}
	r.Get("/pages", require(h.listWikiPages))
	r.Get("/pages/by-slug/{spaceId}/{slug}", require(h.wikiPageBySlug))
	r.Get("/pages/{id}/breadcrumbs", require(h.wikiBreadcrumbs))
	r.Get("/pages/{id}", require(h.wikiPage))
	r.Post("/pages", require(h.createWikiPage))
	r.Put("/pages/{id}", require(h.updateWikiPage))
	r.Delete("/pages/{id}", require(h.deleteWikiPage))
}

func (h handlers) listWikiPages(w http.ResponseWriter, r *http.Request, viewer identity) {
	values := r.URL.Query()
	spaceID := values.Get("space_id")
	if spaceID == "" {
		wikiError(w, 400, "wiki.spaceIdRequired", "space_id is required")
		return
	}
	var query wikipage.Query
	if raw, exists := values["parent_id"]; exists {
		if len(raw) != 1 {
			wikiResponse(w, 400, nil, wikipage.ErrInput)
			return
		}
		query.Parent = wikipage.Parent{Set: true, ID: &raw[0]}
	}
	if raw, exists := values["is_published"]; exists {
		if len(raw) != 1 {
			wikiResponse(w, 400, nil, wikipage.ErrInput)
			return
		}
		// The TypeScript query schema uses JavaScript Boolean coercion.
		value := raw[0] != ""
		query.IsPublished = &value
	}
	if raw, exists := values["q"]; exists && (len(raw) != 1 || raw[0] == "" || len(utf16.Encode([]rune(raw[0]))) > 200) {
		wikiResponse(w, 400, nil, wikipage.ErrInput)
		return
	}
	pages, err := h.wikiPages.List(r.Context(), viewer.UserID, spaceID, query)
	wikiResponse(w, 200, pages, err)
}

func (h handlers) wikiPageBySlug(w http.ResponseWriter, r *http.Request, viewer identity) {
	page, err := h.wikiPages.BySlug(r.Context(), viewer.UserID, chi.URLParam(r, "spaceId"), chi.URLParam(r, "slug"))
	wikiResponse(w, 200, page, err)
}

func (h handlers) wikiBreadcrumbs(w http.ResponseWriter, r *http.Request, viewer identity) {
	trail, err := h.wikiPages.Breadcrumbs(r.Context(), viewer.UserID, chi.URLParam(r, "id"), 0)
	wikiResponse(w, 200, trail, err)
}

func (h handlers) wikiPage(w http.ResponseWriter, r *http.Request, viewer identity) {
	page, err := h.wikiPages.Get(r.Context(), viewer.UserID, chi.URLParam(r, "id"))
	wikiResponse(w, 200, page, err)
}

func (h handlers) createWikiPage(w http.ResponseWriter, r *http.Request, viewer identity) {
	var input wikipage.Create
	if !httpmiddleware.ParseJSON(r, w, &input) {
		return
	}
	page, err := h.wikiPages.Create(r.Context(), viewer.UserID, input)
	wikiResponse(w, 201, page, err)
}

func (h handlers) updateWikiPage(w http.ResponseWriter, r *http.Request, viewer identity) {
	var input wikipage.Update
	if !httpmiddleware.ParseJSON(r, w, &input) {
		return
	}
	page, err := h.wikiPages.Update(r.Context(), viewer.UserID, chi.URLParam(r, "id"), input)
	wikiResponse(w, 200, page, err)
}

func (h handlers) deleteWikiPage(w http.ResponseWriter, r *http.Request, viewer identity) {
	wikiResponse(w, 204, nil, h.wikiPages.Delete(r.Context(), viewer.UserID, chi.URLParam(r, "id")))
}

func wikiResponse(w http.ResponseWriter, status int, value any, err error) {
	switch {
	case errors.Is(err, wikipage.ErrInput):
		wikiError(w, 400, "resource.error.badRequest", "Bad request.")
	case errors.Is(err, wikipage.ErrSpace):
		wikiError(w, 404, "wiki.spaceNotFound", "Space not found")
	case errors.Is(err, wikipage.ErrPage):
		wikiError(w, 404, "wiki.pageNotFound", "Page not found")
	case errors.Is(err, wikipage.ErrSlug):
		wikiError(w, 409, "wiki.slugAlreadyExists", "A page with this slug already exists")
	case err != nil:
		wikiError(w, 500, "resource.error.internal", "Internal server error.")
	case status == 204:
		w.WriteHeader(status)
	default:
		httpmiddleware.WriteJSON(w, status, value)
	}
}

func wikiError(w http.ResponseWriter, status int, key, fallback string) {
	httpmiddleware.WriteJSON(w, status, object{"error": httpmiddleware.ErrorMessage(w, key, fallback)})
}
