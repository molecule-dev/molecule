package app

import (
	"errors"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/streak"
)

var streakSchema = []string{
	`CREATE TABLE IF NOT EXISTS "streaks" (
		"id" UUID PRIMARY KEY NOT NULL, "user_id" UUID NOT NULL, "activity_kind" VARCHAR(64) NOT NULL,
		"current_streak" INTEGER NOT NULL DEFAULT 0 CHECK ("current_streak" >= 0),
		"longest_streak" INTEGER NOT NULL DEFAULT 0 CHECK ("longest_streak" >= "current_streak"),
		"last_activity_date" TIMESTAMPTZ, "freezes_used" INTEGER NOT NULL DEFAULT 0 CHECK ("freezes_used" >= 0),
		"createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
		UNIQUE ("user_id", "activity_kind")
	)`,
	`CREATE INDEX IF NOT EXISTS "idx_streaks_activity" ON "streaks" ("activity_kind")`,
}

func (h handlers) mountStreaks(r chi.Router) {
	require := func(next authenticatedHandler) http.HandlerFunc {
		return h.auth.requireWithError(next, func(w http.ResponseWriter) {
			httpmiddleware.WriteError(w, 401, "resource.error.unauthorized", "Unauthorized.")
		})
	}
	r.Get("/streaks/{activityKind}", require(h.readStreak))
	r.Post("/streaks/{activityKind}", require(h.recordStreak))
	r.Post("/streaks/{activityKind}/freeze", require(h.freezeStreak))
}

func (h handlers) readStreak(w http.ResponseWriter, r *http.Request, viewer identity) {
	state, err := h.streaks.Get(r.Context(), viewer.UserID, chi.URLParam(r, "activityKind"))
	streakResponse(w, state, err, "readFailed", "Failed to read streak")
}

func (h handlers) recordStreak(w http.ResponseWriter, r *http.Request, viewer identity) {
	activity := chi.URLParam(r, "activityKind")
	rules := streak.ResolveConfig(r.Context(), h.registry, viewer.UserID, activity)
	result, err := h.streaks.Record(r.Context(), viewer.UserID, activity, rules, time.Time{})
	streakResponse(w, result, err, "recordFailed", "Failed to record streak activity")
}

func (h handlers) freezeStreak(w http.ResponseWriter, r *http.Request, viewer identity) {
	activity := chi.URLParam(r, "activityKind")
	rules := streak.ResolveConfig(r.Context(), h.registry, viewer.UserID, activity)
	result, err := h.streaks.Freeze(r.Context(), viewer.UserID, activity, rules)
	streakResponse(w, result, err, "freezeFailed", "Failed to consume streak freeze")
}

func streakResponse(w http.ResponseWriter, value any, err error, code, message string) {
	switch {
	case errors.Is(err, streak.ErrInput):
		httpmiddleware.WriteError(w, 400, "streak.error.missingActivityKind", "activity_kind is required")
	case err != nil:
		httpmiddleware.WriteError(w, 500, "streak.error."+code, message)
	default:
		httpmiddleware.WriteJSON(w, 200, value)
	}
}
