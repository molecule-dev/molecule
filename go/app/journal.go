package app

import (
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"strconv"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/middleware/validation"
	"github.com/molecule-dev/molecule/go/resources/journal"
)

var journalSchema = []string{
	`CREATE TABLE IF NOT EXISTS "journal_entries" (
		"id" UUID PRIMARY KEY NOT NULL, "user_id" UUID NOT NULL, "written_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
		"title" TEXT, "body" TEXT, "body_encrypted" TEXT, "body_iv" TEXT, "mood_id" UUID, "prompt_id" UUID,
		"activity_ids" JSONB NOT NULL DEFAULT '[]', "tags" JSONB NOT NULL DEFAULT '[]',
		"word_count" INTEGER NOT NULL DEFAULT 0 CHECK ("word_count" >= 0), "ai_summary" TEXT, "ai_themes" JSONB,
		"is_private" BOOLEAN NOT NULL DEFAULT TRUE, "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
		"updated_at" TIMESTAMPTZ
	)`,
	`CREATE INDEX IF NOT EXISTS "idx_journal_entries_user_written" ON "journal_entries" ("user_id", "written_at" DESC)`,
	`CREATE TABLE IF NOT EXISTS "mood_entries" (
		"id" UUID PRIMARY KEY NOT NULL, "user_id" UUID NOT NULL, "recorded_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
		"score" INTEGER NOT NULL CHECK ("score" BETWEEN 1 AND 5), "energy" INTEGER, "anxiety" INTEGER, "label" TEXT,
		"activities" JSONB NOT NULL DEFAULT '[]', "notes" TEXT, "journal_entry_id" UUID,
		"created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
	)`,
	`CREATE INDEX IF NOT EXISTS "idx_mood_entries_user_recorded" ON "mood_entries" ("user_id", "recorded_at" DESC)`,
}

func (h handlers) mountJournal(r chi.Router) {
	require := func(next authenticatedHandler) http.HandlerFunc {
		return h.auth.requireWithError(next, func(w http.ResponseWriter) {
			journalError(w, http.StatusUnauthorized, "auth.unauthorized", "Unauthorized")
		})
	}
	r.Get("/journal/entries", require(h.listJournalEntries))
	r.Get("/journal/entries/{id}", require(h.readJournalEntry))
	r.Post("/journal/entries", require(h.createJournalEntry))
	r.Put("/journal/entries/{id}", require(h.updateJournalEntry))
	r.Delete("/journal/entries/{id}", require(h.deleteJournalEntry))
	r.Get("/journal/streak", require(h.journalStreak))
	r.Get("/journal/export/{format}", require(h.exportJournal))
}

func (h handlers) listJournalEntries(w http.ResponseWriter, r *http.Request, viewer identity) {
	limit, _ := strconv.ParseFloat(strings.TrimSpace(r.URL.Query().Get("limit")), 64)
	if math.IsNaN(limit) || limit == 0 {
		limit = 100
	}
	result, err := h.journal.List(r.Context(), viewer.UserID, int(min(200, max(1, limit))))
	journalResponse(w, http.StatusOK, result, err)
}

func (h handlers) readJournalEntry(w http.ResponseWriter, r *http.Request, viewer identity) {
	result, err := h.journal.Read(r.Context(), viewer.UserID, chi.URLParam(r, "id"))
	journalResponse(w, http.StatusOK, result, err)
}

func (h handlers) createJournalEntry(w http.ResponseWriter, r *http.Request, viewer identity) {
	input, ok := journalInput(w, r, true)
	if !ok {
		return
	}
	result, err := h.journal.Create(r.Context(), viewer.UserID, input)
	journalResponse(w, http.StatusCreated, result, err)
}

func (h handlers) updateJournalEntry(w http.ResponseWriter, r *http.Request, viewer identity) {
	input, ok := journalInput(w, r, false)
	if !ok {
		return
	}
	result, err := h.journal.Update(r.Context(), viewer.UserID, chi.URLParam(r, "id"), input)
	journalResponse(w, http.StatusOK, result, err)
}

func journalInput(w http.ResponseWriter, r *http.Request, create bool) (journal.Input, bool) {
	var raw json.RawMessage
	if !httpmiddleware.ParseJSONValue(r, w, &raw) {
		return journal.Input{}, false
	}
	input, issues := journal.DecodeInput(raw, create)
	if len(issues) != 0 {
		validation.WriteFailure(w, validation.Options{}, issues)
		return journal.Input{}, false
	}
	return input, true
}

func (h handlers) deleteJournalEntry(w http.ResponseWriter, r *http.Request, viewer identity) {
	err := h.journal.Delete(r.Context(), viewer.UserID, chi.URLParam(r, "id"))
	journalResponse(w, http.StatusNoContent, nil, err)
}

func (h handlers) journalStreak(w http.ResponseWriter, r *http.Request, viewer identity) {
	result, err := h.journal.Streak(r.Context(), viewer.UserID)
	journalResponse(w, http.StatusOK, object{"streak": result}, err)
}

func (h handlers) exportJournal(w http.ResponseWriter, r *http.Request, viewer identity) {
	result, err := h.journal.Export(r.Context(), viewer.UserID, chi.URLParam(r, "format"))
	if err != nil {
		journalResponse(w, 0, nil, err)
		return
	}
	w.Header().Set("Content-Type", result.ContentType)
	w.Header().Set("Content-Disposition", `attachment; filename="`+result.Name+`"`)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	_, _ = w.Write(result.Body)
}

func journalError(w http.ResponseWriter, status int, key, fallback string) {
	httpmiddleware.WriteJSON(w, status, object{"error": httpmiddleware.ErrorMessage(w, key, fallback)})
}

func journalResponse(w http.ResponseWriter, status int, value any, err error) {
	var validation *journal.InputError
	switch {
	case err == nil && status == http.StatusNoContent:
		w.WriteHeader(status)
	case err == nil:
		httpmiddleware.WriteJSON(w, status, value)
	case errors.As(err, &validation):
		httpmiddleware.WriteJSON(w, http.StatusBadRequest, object{"error": httpmiddleware.ErrorMessage(w, "validation.failed", "Validation failed"),
			"errors": []object{{"field": validation.Field, "message": "Invalid input", "code": "custom"}}})
	case errors.Is(err, journal.ErrFormat):
		journalError(w, http.StatusBadRequest, "journal.invalidExportFormat", "Unsupported export format.")
	case errors.Is(err, journal.ErrExportSize):
		journalError(w, http.StatusRequestEntityTooLarge, "journal.exportTooLarge", "Journal export exceeds the size limit.")
	case errors.Is(err, journal.ErrNotFound):
		journalError(w, http.StatusNotFound, "journal.notFound", "Journal entry not found")
	default:
		journalError(w, http.StatusInternalServerError, "errors.internalServer", "Internal server error")
	}
}
