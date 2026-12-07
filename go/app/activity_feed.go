package app

import (
	"encoding/json"
	"errors"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/activityfeed"
)

var activityFeedSchema = []string{
	`CREATE TABLE IF NOT EXISTS "activities" (
		"id" UUID PRIMARY KEY NOT NULL, "actorId" VARCHAR(255) NOT NULL, "action" VARCHAR(255) NOT NULL,
		"resourceType" VARCHAR(255) NOT NULL, "resourceId" VARCHAR(255) NOT NULL, "metadata" JSONB,
		"createdAt" TIMESTAMPTZ NOT NULL
	)`,
	`CREATE TABLE IF NOT EXISTS "activity_seen_status" (
		"userId" VARCHAR(255) PRIMARY KEY NOT NULL, "lastSeenActivityId" UUID NOT NULL, "updatedAt" TIMESTAMPTZ NOT NULL
	)`,
	`CREATE TABLE IF NOT EXISTS "activity_feed_lock" ("id" TEXT PRIMARY KEY NOT NULL)`,
	`INSERT INTO "activity_feed_lock" ("id") VALUES ('activities') ON CONFLICT DO NOTHING`,
	`CREATE INDEX IF NOT EXISTS "idx_activities_createdAt" ON "activities" ("createdAt" DESC)`,
	`CREATE INDEX IF NOT EXISTS "idx_activities_resource" ON "activities" ("resourceType", "resourceId", "createdAt" DESC)`,
	`CREATE INDEX IF NOT EXISTS "idx_activities_actor" ON "activities" ("actorId")`,
}

func (h handlers) mountActivityFeed(r chi.Router) {
	require := func(next authenticatedHandler) http.HandlerFunc {
		return h.auth.requireWithError(next, func(w http.ResponseWriter) {
			httpmiddleware.WriteError(w, 401, "resource.error.unauthorized", "Unauthorized.")
		})
	}
	r.Post("/activities", require(h.logActivity))
	r.Get("/activities/feed", require(h.activityFeed))
	r.Get("/activities/unseen", require(h.unseenActivities))
	r.Post("/activities/seen", require(h.markActivitiesSeen))
	r.Get("/activities/{resourceType}/{resourceId}", h.auth.requireWithError(h.activityTimeline, func(w http.ResponseWriter) {
		httpmiddleware.WriteError(w, 401, "auth.unauthorized", "Unauthorized")
	}))
}

func (h handlers) logActivity(w http.ResponseWriter, r *http.Request, viewer identity) {
	if !h.limiter.allow(w, r, "activity-log", viewer.UserID, 60) {
		return
	}
	var input activityfeed.Input
	if !parseActivity(w, r, &input) {
		return
	}
	result, err := h.activities.Log(r.Context(), viewer.UserID, input)
	activityResponse(w, 201, result, err, "logFailed", "Failed to log activity")
}

func (h handlers) activityFeed(w http.ResponseWriter, r *http.Request, viewer identity) {
	q := r.URL.Query()
	limit, offset := queryLimitOffset(r)
	result, err := h.activities.List(r.Context(), viewer.UserID, activityfeed.Filter{ResourceType: q.Get("resourceType"), Action: q.Get("action"), Limit: limit, Offset: offset})
	activityResponse(w, 200, result, err, "feedFailed", "Failed to get activity feed")
}

func (h handlers) activityTimeline(w http.ResponseWriter, r *http.Request, viewer identity) {
	kind, id := chi.URLParam(r, "resourceType"), chi.URLParam(r, "resourceId")
	if !resourcewire.ReferenceSegment(kind) || !resourcewire.ReferenceSegment(id) {
		httpmiddleware.WriteError(w, 400, "activityFeed.error.missingResource", "Resource type and ID are required")
		return
	}
	limit, offset := queryLimitOffset(r)
	result, err := h.activities.List(r.Context(), viewer.UserID, activityfeed.Filter{ResourceType: kind, ResourceID: id, Limit: limit, Offset: offset})
	activityResponse(w, 200, result, err, "timelineFailed", "Failed to get activity timeline")
}

func (h handlers) markActivitiesSeen(w http.ResponseWriter, r *http.Request, viewer identity) {
	var input struct {
		UpToID string `json:"upToId"`
	}
	if !parseActivity(w, r, &input) {
		return
	}
	err := h.activities.MarkSeen(r.Context(), viewer.UserID, input.UpToID)
	activityResponse(w, 204, nil, err, "markSeenFailed", "Failed to mark activities as seen")
}

func (h handlers) unseenActivities(w http.ResponseWriter, r *http.Request, viewer identity) {
	count, err := h.activities.Unseen(r.Context(), viewer.UserID)
	activityResponse(w, 200, object{"count": count}, err, "unseenFailed", "Failed to get unseen count")
}

func parseActivity(w http.ResponseWriter, r *http.Request, value any) bool {
	var raw json.RawMessage
	if !httpmiddleware.ParseJSON(r, w, &raw) {
		return false
	}
	if json.Unmarshal(raw, value) != nil {
		activityResponse(w, 400, nil, activityfeed.ErrInput, "", "")
		return false
	}
	if _, event := value.(*activityfeed.Input); event {
		var fields map[string]json.RawMessage
		_ = json.Unmarshal(raw, &fields)
		if string(fields["metadata"]) == "null" {
			activityResponse(w, 400, nil, activityfeed.ErrInput, "", "")
			return false
		}
	}
	return true
}

func activityResponse(w http.ResponseWriter, status int, value any, err error, suffix, message string) {
	w.Header().Set("Cache-Control", "no-store")
	switch {
	case errors.Is(err, activityfeed.ErrInput):
		httpmiddleware.WriteError(w, 400, "activityFeed.error.validationFailed", "Invalid activity input")
	case errors.Is(err, activityfeed.ErrCursor):
		httpmiddleware.WriteError(w, 400, "activityFeed.error.validationFailed", "Invalid activity position")
	case errors.Is(err, activityfeed.ErrActor):
		httpmiddleware.WriteError(w, 401, "resource.error.unauthorized", "Unauthorized.")
	case err != nil:
		httpmiddleware.WriteError(w, 500, "activityFeed.error."+suffix, message)
	case status == 204:
		w.WriteHeader(status)
	default:
		httpmiddleware.WriteJSON(w, status, value)
	}
}
