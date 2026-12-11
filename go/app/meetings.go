package app

import (
	"errors"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/meeting"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

func meetingSchema(pool database.Pool) []string {
	idDefault := generatedUUIDDefault(pool)
	return []string{
		`CREATE TABLE IF NOT EXISTS "meetings" (
		"id" UUID PRIMARY KEY` + idDefault + ` NOT NULL, "owner_id" UUID NOT NULL, "title" VARCHAR(255) NOT NULL,
		"description" TEXT, "status" VARCHAR(20) NOT NULL DEFAULT 'scheduled' CHECK ("status" IN ('scheduled','in_progress','completed','cancelled')),
		"scheduled_at" TIMESTAMPTZ, "started_at" TIMESTAMPTZ, "ended_at" TIMESTAMPTZ,
		"duration_seconds" INTEGER NOT NULL DEFAULT 0 CHECK ("duration_seconds" >= 0), "recording_url" TEXT,
		"transcript" TEXT, "summary" TEXT, "attendees" JSONB NOT NULL DEFAULT '[]',
		"created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP, "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
	)`,
		`CREATE INDEX IF NOT EXISTS "meetings_owner_id_index" ON "meetings" ("owner_id")`,
		`CREATE INDEX IF NOT EXISTS "meetings_status_index" ON "meetings" ("status")`,
		`CREATE INDEX IF NOT EXISTS "meetings_scheduled_at_index" ON "meetings" ("scheduled_at" DESC)`,
		`CREATE TABLE IF NOT EXISTS "meeting_action_items" (
		"id" UUID PRIMARY KEY` + idDefault + ` NOT NULL, "meeting_id" UUID NOT NULL REFERENCES "meetings" ("id") ON DELETE CASCADE,
		"description" TEXT NOT NULL, "assignee" VARCHAR(255), "due_date" DATE,
		"is_completed" BOOLEAN NOT NULL DEFAULT FALSE, "source_excerpt" TEXT,
		"created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP, "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
	)`,
		`CREATE INDEX IF NOT EXISTS "meeting_action_items_meeting_id_index" ON "meeting_action_items" ("meeting_id")`,
	}
}

func (h handlers) mountMeetings(r chi.Router) {
	require := func(next authenticatedHandler) http.HandlerFunc {
		return h.auth.requireWithError(func(w http.ResponseWriter, r *http.Request, viewer identity) {
			w.Header().Set("Cache-Control", "no-store")
			next(w, r, viewer)
		}, func(w http.ResponseWriter) {
			httpmiddleware.WriteJSON(w, http.StatusUnauthorized, object{"error": httpmiddleware.ErrorMessage(w, "resource.error.unauthorized", "Unauthorized.")})
		})
	}
	r.Get("/meetings", require(h.listMeetings))
	r.Post("/meetings", validatedResourceBody(require, meeting.DecodeCreate, h.createMeeting))
	r.Get("/meetings/{id}", require(h.readMeeting))
	r.Put("/meetings/{id}", validatedResourceBody(require, meeting.DecodeUpdate, h.updateMeeting))
	r.Delete("/meetings/{id}", require(h.deleteMeeting))
	r.Get("/meetings/{id}/action-items", require(h.listMeetingActions))
	r.Post("/meetings/{id}/action-items", validatedResourceBody(require, meeting.DecodeCreateAction, h.createMeetingAction))
	r.Put("/meetings/{id}/action-items/{itemId}", validatedResourceBody(require, meeting.DecodeUpdateAction, h.updateMeetingAction))
	r.Delete("/meetings/{id}/action-items/{itemId}", require(h.deleteMeetingAction))
}

func (h handlers) listMeetings(w http.ResponseWriter, r *http.Request, viewer identity) {
	query := r.URL.Query()
	page, limit := 1, 50
	for _, field := range []struct {
		key    string
		target *int
	}{{"page", &page}, {"limit", &limit}} {
		if len(query[field.key]) != 1 {
			continue
		}
		value, issues := validation.BoundedInteger(field.key, validation.QueryNumber(query.Get(field.key)), validation.IntegerBounds{ExclusiveMin: field.key == "page"})
		if len(issues) != 0 {
			meetingResponse(w, 0, nil, meeting.ErrInput)
			return
		}
		*field.target = value
	}
	var status meeting.Status
	if len(query["status"]) == 1 {
		status = meeting.Status(query.Get("status"))
	}
	result, err := h.meetings.List(r.Context(), viewer.UserID, status, page, limit)
	meetingResponse(w, http.StatusOK, result, err)
}

func (h handlers) createMeeting(w http.ResponseWriter, r *http.Request, viewer identity, input meeting.Create) {
	result, err := h.meetings.Create(r.Context(), viewer.UserID, input)
	meetingResponse(w, http.StatusCreated, result, err)
}

func (h handlers) readMeeting(w http.ResponseWriter, r *http.Request, viewer identity) {
	result, err := h.meetings.Read(r.Context(), viewer.UserID, chi.URLParam(r, "id"))
	meetingResponse(w, http.StatusOK, result, err)
}

func (h handlers) updateMeeting(w http.ResponseWriter, r *http.Request, viewer identity, input meeting.Update) {
	result, err := h.meetings.Update(r.Context(), viewer.UserID, chi.URLParam(r, "id"), input)
	meetingResponse(w, http.StatusOK, result, err)
}

func (h handlers) deleteMeeting(w http.ResponseWriter, r *http.Request, viewer identity) {
	err := h.meetings.Delete(r.Context(), viewer.UserID, chi.URLParam(r, "id"))
	meetingResponse(w, http.StatusNoContent, nil, err)
}

func (h handlers) listMeetingActions(w http.ResponseWriter, r *http.Request, viewer identity) {
	result, err := h.meetings.ListActions(r.Context(), viewer.UserID, chi.URLParam(r, "id"))
	meetingResponse(w, http.StatusOK, result, err)
}

func (h handlers) createMeetingAction(w http.ResponseWriter, r *http.Request, viewer identity, input meeting.ActionUpdate) {
	result, err := h.meetings.CreateAction(r.Context(), viewer.UserID, chi.URLParam(r, "id"), input)
	meetingResponse(w, http.StatusCreated, result, err)
}

func (h handlers) updateMeetingAction(w http.ResponseWriter, r *http.Request, viewer identity, input meeting.ActionUpdate) {
	result, err := h.meetings.UpdateAction(r.Context(), viewer.UserID, chi.URLParam(r, "id"), chi.URLParam(r, "itemId"), input)
	if errors.Is(err, meeting.ErrNotFound) {
		err = meeting.ErrItem
	}
	meetingResponse(w, http.StatusOK, result, err)
}

func (h handlers) deleteMeetingAction(w http.ResponseWriter, r *http.Request, viewer identity) {
	err := h.meetings.DeleteAction(r.Context(), viewer.UserID, chi.URLParam(r, "id"), chi.URLParam(r, "itemId"))
	if errors.Is(err, meeting.ErrNotFound) {
		err = meeting.ErrItem
	}
	meetingResponse(w, http.StatusNoContent, nil, err)
}

func meetingResponse(w http.ResponseWriter, status int, value any, err error) {
	switch {
	case err == nil && status == http.StatusNoContent:
		w.WriteHeader(status)
	case err == nil:
		httpmiddleware.WriteJSON(w, status, value)
	case errors.Is(err, meeting.ErrNotFound):
		httpmiddleware.WriteJSON(w, http.StatusNotFound, object{"error": httpmiddleware.ErrorMessage(w, "meeting.notFound", "Meeting not found")})
	case errors.Is(err, meeting.ErrItem):
		httpmiddleware.WriteJSON(w, http.StatusNotFound, object{"error": httpmiddleware.ErrorMessage(w, "actionItem.notFound", "Action item not found")})
	case errors.Is(err, meeting.ErrInput):
		httpmiddleware.WriteJSON(w, http.StatusBadRequest, object{"error": httpmiddleware.ErrorMessage(w, "validation.failed", "Validation failed"),
			"errors": []object{{"field": "", "message": "Invalid meeting input", "code": "custom"}}})
	default:
		httpmiddleware.WriteError(w, http.StatusInternalServerError, "server.error.internal", "Internal server error.")
	}
}
