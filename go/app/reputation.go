package app

import (
	"errors"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/reputation"
)

var reputationSchema = []string{
	`CREATE TABLE IF NOT EXISTS "reputation_scores" (
		"userId" UUID PRIMARY KEY NOT NULL, "score" INTEGER NOT NULL DEFAULT 0,
		"level" INTEGER NOT NULL DEFAULT 0, "updatedAt" TIMESTAMPTZ NOT NULL
	)`,
	`CREATE TABLE IF NOT EXISTS "reputation_events" (
		"id" UUID PRIMARY KEY NOT NULL, "userId" UUID NOT NULL, "kind" VARCHAR(64) NOT NULL,
		"delta" INTEGER NOT NULL, "sourceId" TEXT, "metadata" JSONB, "createdAt" TIMESTAMPTZ NOT NULL
	)`,
	`CREATE TABLE IF NOT EXISTS "badges" (
		"id" UUID PRIMARY KEY NOT NULL, "userId" UUID NOT NULL, "kind" VARCHAR(64) NOT NULL,
		"awardedAt" TIMESTAMPTZ NOT NULL, UNIQUE ("userId", "kind")
	)`,
	`CREATE INDEX IF NOT EXISTS "reputation_scores_score_index" ON "reputation_scores" ("score")`,
	`CREATE INDEX IF NOT EXISTS "reputation_scores_level_index" ON "reputation_scores" ("level")`,
	`CREATE INDEX IF NOT EXISTS "reputation_scores_updatedAt_index" ON "reputation_scores" ("updatedAt")`,
	`CREATE INDEX IF NOT EXISTS "reputation_events_userId_index" ON "reputation_events" ("userId")`,
	`CREATE INDEX IF NOT EXISTS "reputation_events_kind_index" ON "reputation_events" ("kind")`,
	`CREATE INDEX IF NOT EXISTS "reputation_events_sourceId_index" ON "reputation_events" ("sourceId")`,
	`CREATE INDEX IF NOT EXISTS "reputation_events_createdAt_index" ON "reputation_events" ("createdAt")`,
	`CREATE INDEX IF NOT EXISTS "badges_kind_index" ON "badges" ("kind")`,
	`CREATE INDEX IF NOT EXISTS "badges_awardedAt_index" ON "badges" ("awardedAt")`,
}

func (h handlers) mountReputation(r chi.Router) {
	r.Get("/users/{id}/reputation", h.reputationScore)
	r.Get("/users/{id}/badges", h.reputationBadges)
}

func (h handlers) reputationScore(w http.ResponseWriter, r *http.Request) {
	value, err := h.reputation.GetScore(r.Context(), chi.URLParam(r, "id"))
	reputationResponse(w, value, err, "readFailed", "Failed to read reputation")
}

func (h handlers) reputationBadges(w http.ResponseWriter, r *http.Request) {
	value, err := h.reputation.ListBadges(r.Context(), chi.URLParam(r, "id"))
	reputationResponse(w, value, err, "badgesFailed", "Failed to list badges")
}

func reputationResponse(w http.ResponseWriter, value any, err error, suffix, message string) {
	switch {
	case errors.Is(err, reputation.ErrInput):
		httpmiddleware.WriteError(w, 400, "reputation.error.missingUserId", "userId is required")
	case err != nil:
		httpmiddleware.WriteError(w, 500, "reputation.error."+suffix, message)
	default:
		httpmiddleware.WriteJSON(w, 200, value)
	}
}
