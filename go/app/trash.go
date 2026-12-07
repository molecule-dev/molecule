package app

import (
	"encoding/json"
	"errors"
	"math"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/trash"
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
	input := trash.Input{Snapshot: body["snapshot"]}
	if raw, present := body["reason"]; present && json.Unmarshal(raw, &input.Reason) != nil {
		trashResponse(w, 400, nil, trash.ErrInvalidReason, "", "")
		return
	}
	if raw, present := body["ttlMs"]; present {
		var ttl *float64
		if err := json.Unmarshal(raw, &ttl); err != nil || ttl != nil && (*ttl < 1 || *ttl > 8640000000000000 || math.Trunc(*ttl) != *ttl) {
			trashResponse(w, 400, nil, trash.ErrInvalidTTL, "", "")
			return
		}
		if ttl != nil {
			millis := int64(*ttl)
			input.TTLMillis = &millis
		}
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
	items, err := h.trash.List(r.Context(), viewer.UserID, trashOptions(r))
	trashResponse(w, 200, items, err, "listFailed", "Failed to list trashed items")
}

func (h handlers) countTrash(w http.ResponseWriter, r *http.Request, viewer identity) {
	total, err := h.trash.Count(r.Context(), viewer.UserID, trashOptions(r))
	trashResponse(w, 200, map[string]int64{"total": total}, err, "countFailed", "Failed to count trashed items")
}

func (h handlers) readTrash(w http.ResponseWriter, r *http.Request, viewer identity) {
	item, err := h.trash.Read(r.Context(), viewer.UserID, chi.URLParam(r, "trashId"))
	trashResponse(w, 200, item, err, "readFailed", "Failed to read trashed item")
}

func (h handlers) restoreTrash(w http.ResponseWriter, r *http.Request, viewer identity) {
	item, err := h.trash.Restore(r.Context(), viewer.UserID, chi.URLParam(r, "trashId"))
	trashResponse(w, 200, item, err, "restoreFailed", "Failed to restore trashed item")
}

func (h handlers) purgeTrash(w http.ResponseWriter, r *http.Request, viewer identity) {
	item, err := h.trash.Purge(r.Context(), viewer.UserID, chi.URLParam(r, "trashId"))
	trashResponse(w, 200, item, err, "purgeFailed", "Failed to purge trashed item")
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
