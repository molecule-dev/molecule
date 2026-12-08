package app

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/activityfeed"
	"github.com/molecule-dev/molecule/go/utilities/validation"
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
	input, ok := parseActivity(w, r, activityfeed.DecodeEvent)
	if !ok {
		return
	}
	result, err := h.activities.Log(r.Context(), viewer.UserID, input)
	activityResponse(w, 201, result, err, "logFailed", "Failed to log activity")
}

func (h handlers) activityFeed(w http.ResponseWriter, r *http.Request, viewer identity) {
	q := r.URL.Query()
	limit, offset := queryDecimalBounds(r)
	result, err := h.activities.Feed(r.Context(), viewer.UserID, activityfeed.FeedQuery{
		Pagination:   activityfeed.Pagination{Limit: limit, Offset: offset},
		ResourceType: activityFilter(q, "resourceType"), Action: activityFilter(q, "action"),
	})
	activityResponse(w, 200, result, err, "feedFailed", "Failed to get activity feed")
}

func (h handlers) activityTimeline(w http.ResponseWriter, r *http.Request, viewer identity) {
	kind, id := chi.URLParam(r, "resourceType"), chi.URLParam(r, "resourceId")
	if !resourcewire.ReferenceSegment(kind) || !resourcewire.ReferenceSegment(id) {
		httpmiddleware.WriteError(w, 400, "activityFeed.error.missingResource", "Resource type and ID are required")
		return
	}
	limit, offset := queryDecimalBounds(r)
	result, err := h.activities.Timeline(r.Context(), viewer.UserID, kind, id, activityfeed.Pagination{Limit: limit, Offset: offset})
	activityResponse(w, 200, result, err, "timelineFailed", "Failed to get timeline")
}

func activityFilter(query url.Values, key string) *string {
	if !query.Has(key) {
		return nil
	}
	value := query.Get(key)
	return &value
}

func (h handlers) markActivitiesSeen(w http.ResponseWriter, r *http.Request, viewer identity) {
	position, ok := parseActivity(w, r, activityfeed.DecodeReadPosition)
	if !ok {
		return
	}
	err := h.activities.MarkSeen(r.Context(), viewer.UserID, position)
	activityResponse(w, 204, nil, err, "markSeenFailed", "Failed to mark activities as seen")
}

func (h handlers) unseenActivities(w http.ResponseWriter, r *http.Request, viewer identity) {
	count, err := h.activities.Unseen(r.Context(), viewer.UserID)
	activityResponse(w, 200, object{"count": count}, err, "unseenFailed", "Failed to get unseen count")
}

func parseActivity[T any](w http.ResponseWriter, r *http.Request, decode func(json.RawMessage) (T, []validation.Issue)) (T, bool) {
	var raw json.RawMessage
	if !httpmiddleware.ParseJSONValue(r, w, &raw) {
		var zero T
		return zero, false
	}
	input, issues := decode(raw)
	if len(issues) == 0 {
		return input, true
	}
	messages := make([]string, len(issues))
	for i, issue := range issues {
		messages[i] = issue.Field + ": " + issue.Message
	}
	w.Header().Set("Cache-Control", "no-store")
	httpmiddleware.WriteError(w, http.StatusBadRequest, "activityFeed.error.validationFailed", strings.Join(messages, ", "))
	return input, false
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
