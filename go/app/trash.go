package app

import (
	"encoding/json"
	"errors"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/trash"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

var trashSchema = []string{
	`CREATE TABLE IF NOT EXISTS "trashedItems" (
		"id" UUID PRIMARY KEY NOT NULL, "resourceType" VARCHAR(255) NOT NULL, "resourceId" VARCHAR(255) NOT NULL,
		"userId" UUID, "snapshot" TEXT NOT NULL, "reason" TEXT, "trashedAt" TIMESTAMPTZ NOT NULL,
		"expiresAt" TIMESTAMPTZ, "restoredAt" TIMESTAMPTZ, "restoredBy" UUID, "purgedAt" TIMESTAMPTZ,
		CONSTRAINT "uq_trashed_items_resource_active" UNIQUE ("resourceType", "resourceId", "trashedAt")
	)`,
	`CREATE INDEX IF NOT EXISTS "idx_trashed_items_user" ON "trashedItems" ("userId")`,
	`CREATE INDEX IF NOT EXISTS "idx_trashed_items_trashed_at" ON "trashedItems" ("trashedAt")`,
	`CREATE INDEX IF NOT EXISTS "idx_trashed_items_expires_at" ON "trashedItems" ("expiresAt")`,
	`CREATE INDEX IF NOT EXISTS "idx_trashed_items_restored_at" ON "trashedItems" ("restoredAt")`,
	`CREATE INDEX IF NOT EXISTS "idx_trashed_items_purged_at" ON "trashedItems" ("purgedAt")`,
}

func (h handlers) mountTrash(r chi.Router) {
	r.Post("/{resourceType}/{resourceId}/trash", h.auth.require(h.createTrash))
	r.Get("/trash", h.auth.require(h.listTrash))
	r.Get("/trash/count", h.auth.require(h.countTrash))
	r.Get("/trash/{trashId}", h.auth.require(h.readTrash))
	r.Post("/trash/{trashId}/restore", h.auth.require(h.restoreTrash))
	r.Post("/trash/{trashId}/purge", h.auth.require(h.purgeTrash))
}

func (h handlers) createTrash(w http.ResponseWriter, r *http.Request, viewer identity) {
	var body map[string]json.RawMessage
	if !httpmiddleware.ParseJSON(r, w, &body) {
		return
	}
	input, issues := trash.ParseInput(body)
	if len(issues) != 0 {
		message := (&validation.IssuesError{Issues: issues}).Error()
		httpmiddleware.WriteJSON(w, 400, httpmiddleware.ErrorBody{Error: message, ErrorKey: "trash.error.validationFailed"})
		return
	}
	parent := trash.OwnerContext{UserID: viewer.UserID,
		ResourceType: chi.URLParam(r, "resourceType"), ResourceID: chi.URLParam(r, "resourceId")}
	item, err := h.trash.Create(r.Context(), parent, input)
	trashResponse(w, 201, item, err, "trashFailed", "Failed to trash item")
}

func trashOptions(r *http.Request) trash.Options {
	query := r.URL.Query()
	limit, offset := boundedPage(query)
	inactive := query.Get("includeInactive")
	return trash.Options{ResourceType: query.Get("resourceType"), IncludeInactive: inactive == "true" || inactive == "1", Limit: limit, Offset: offset}
}

func (h handlers) listTrash(w http.ResponseWriter, r *http.Request, viewer identity) {
	items, err := h.trash.ForActor(viewer.UserID, h.trashAdmin).List(r.Context(), trashRequestedUser(r), trashOptions(r))
	trashResponse(w, 200, items, err, "listFailed", "Failed to list trashed items")
}

func (h handlers) countTrash(w http.ResponseWriter, r *http.Request, viewer identity) {
	total, err := h.trash.ForActor(viewer.UserID, h.trashAdmin).Count(r.Context(), trashRequestedUser(r), trashOptions(r))
	trashResponse(w, 200, map[string]int64{"total": total}, err, "countFailed", "Failed to count trashed items")
}

func (h handlers) readTrash(w http.ResponseWriter, r *http.Request, viewer identity) {
	item, err := h.trash.ForActor(viewer.UserID, h.trashAdmin).Read(r.Context(), chi.URLParam(r, "trashId"))
	trashResponse(w, 200, item, err, "readFailed", "Failed to read trashed item")
}

func (h handlers) restoreTrash(w http.ResponseWriter, r *http.Request, viewer identity) {
	item, err := h.trash.ForActor(viewer.UserID, h.trashAdmin).Restore(r.Context(), chi.URLParam(r, "trashId"))
	trashResponse(w, 200, item, err, "restoreFailed", "Failed to restore trashed item")
}

func (h handlers) purgeTrash(w http.ResponseWriter, r *http.Request, viewer identity) {
	item, err := h.trash.ForActor(viewer.UserID, h.trashAdmin).Purge(r.Context(), chi.URLParam(r, "trashId"))
	trashResponse(w, 200, item, err, "purgeFailed", "Failed to purge trashed item")
}

func trashRequestedUser(r *http.Request) string {
	if users := r.URL.Query()["userId"]; len(users) == 1 {
		return users[0]
	}
	return ""
}

func trashResponse(w http.ResponseWriter, status int, result any, err error, code, message string) {
	switch {
	case errors.Is(err, trash.ErrNotFound):
		httpmiddleware.WriteError(w, 404, "trash.error.notFound", "Trashed item not found")
	case errors.Is(err, trash.ErrResolved):
		httpmiddleware.WriteError(w, 409, "trash.error.alreadyResolved", "Trashed item has already been restored or purged")
	case errors.Is(err, trash.ErrNoRestore):
		httpmiddleware.WriteError(w, 501, "trash.error.noRestoreHandler", "No restore handler is registered for this resource type")
	case errors.Is(err, trash.ErrInvalidData):
		httpmiddleware.WriteError(w, 400, "trash.error.validationFailed", "snapshot: Invalid input")
	case errors.Is(err, trash.ErrInvalidReason):
		httpmiddleware.WriteError(w, 400, "trash.error.validationFailed", "reason: Invalid input")
	case errors.Is(err, trash.ErrInvalidTTL):
		httpmiddleware.WriteError(w, 400, "trash.error.validationFailed", "ttlMs: Invalid input")
	case err != nil:
		httpmiddleware.WriteError(w, 500, "trash.error."+code, message)
	default:
		httpmiddleware.WriteJSON(w, status, result)
	}
}
