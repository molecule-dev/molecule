package app

import (
	"encoding/json"
	"errors"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	validationmiddleware "github.com/molecule-dev/molecule/go/middleware/validation"
	"github.com/molecule-dev/molecule/go/resources/eventtype"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

var eventTypeSchema = []string{
	`CREATE TABLE IF NOT EXISTS "event_types" (
		"id" UUID PRIMARY KEY NOT NULL, "owner_id" UUID NOT NULL, "name" VARCHAR(120) NOT NULL, "slug" VARCHAR(80) NOT NULL UNIQUE,
		"description" TEXT, "duration_minutes" INTEGER NOT NULL DEFAULT 30 CHECK ("duration_minutes" BETWEEN 5 AND 480),
		"location_kind" VARCHAR(20) NOT NULL DEFAULT 'video' CHECK ("location_kind" IN ('video','phone','in_person','custom')), "location_value" JSONB,
		"buffer_before_minutes" INTEGER NOT NULL DEFAULT 0 CHECK ("buffer_before_minutes" BETWEEN 0 AND 240),
		"buffer_after_minutes" INTEGER NOT NULL DEFAULT 0 CHECK ("buffer_after_minutes" BETWEEN 0 AND 240),
		"min_notice_minutes" INTEGER NOT NULL DEFAULT 240 CHECK ("min_notice_minutes" BETWEEN 0 AND 10080),
		"max_per_day" INTEGER CHECK ("max_per_day" BETWEEN 1 AND 100), "requires_confirmation" BOOLEAN NOT NULL DEFAULT FALSE,
		"color" VARCHAR(40), "is_active" BOOLEAN NOT NULL DEFAULT TRUE, "position" INTEGER NOT NULL DEFAULT 0,
		"created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP, "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
	)`,
	`CREATE INDEX IF NOT EXISTS "event_types_owner_id_index" ON "event_types" ("owner_id")`,
	`CREATE INDEX IF NOT EXISTS "event_types_is_active_index" ON "event_types" ("is_active")`,
	`CREATE TABLE IF NOT EXISTS "availability_rules" (
		"id" UUID PRIMARY KEY NOT NULL, "user_id" UUID NOT NULL, "day_of_week" SMALLINT NOT NULL CHECK ("day_of_week" BETWEEN 0 AND 6),
		"start_minute" INTEGER NOT NULL CHECK ("start_minute" BETWEEN 0 AND 1439),
		"end_minute" INTEGER NOT NULL CHECK ("end_minute" > "start_minute" AND "end_minute" <= 1440),
		"timezone" VARCHAR(80) NOT NULL DEFAULT 'UTC', "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
	)`,
	`CREATE INDEX IF NOT EXISTS "availability_rules_user_id_index" ON "availability_rules" ("user_id")`,
	`CREATE INDEX IF NOT EXISTS "availability_rules_day_of_week_index" ON "availability_rules" ("day_of_week")`,
}

func (h handlers) mountEventTypes(r chi.Router) {
	require := func(next authenticatedHandler) http.HandlerFunc {
		return h.auth.requireWithError(func(w http.ResponseWriter, r *http.Request, viewer identity) {
			w.Header().Set("Cache-Control", "no-store")
			next(w, r, viewer)
		}, func(w http.ResponseWriter) {
			httpmiddleware.WriteJSON(w, http.StatusUnauthorized, object{"error": httpmiddleware.ErrorMessage(w, "resource.error.unauthorized", "Unauthorized.")})
		})
	}
	r.Get("/event-types/by-slug/{slug}", h.publicEventType)
	r.Get("/event-types/by-slug/{slug}/availability", h.publicEventAvailability)
	r.Get("/event-types/availability/rules", require(h.listEventTypeRules))
	r.Put("/event-types/availability/rules", eventTypeBody(require, eventtype.DecodeRules, h.setEventTypeRules))
	r.Get("/event-types", require(h.listEventTypes))
	r.Post("/event-types", eventTypeBody(require, func(raw json.RawMessage) (eventtype.Input, []validation.Issue) {
		return eventtype.DecodeInput(raw, true)
	}, h.createEventType))
	r.Get("/event-types/{id}", require(h.readEventType))
	r.Put("/event-types/{id}", eventTypeBody(require, func(raw json.RawMessage) (eventtype.Input, []validation.Issue) {
		return eventtype.DecodeInput(raw, false)
	}, h.updateEventType))
	r.Delete("/event-types/{id}", require(h.deleteEventType))
}

func eventTypeBody[T any](authenticate func(authenticatedHandler) http.HandlerFunc, decode func(json.RawMessage) (T, []validation.Issue),
	handle func(http.ResponseWriter, *http.Request, identity, T)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		var raw json.RawMessage
		if !httpmiddleware.ParseJSONValue(r, w, &raw) {
			return
		}
		value, issues := decode(raw)
		if len(issues) != 0 {
			validationmiddleware.WriteFailure(w, validationmiddleware.Options{}, issues)
			return
		}
		authenticate(func(w http.ResponseWriter, r *http.Request, viewer identity) {
			handle(w, r, viewer, value)
		})(w, r)
	}
}

func (h handlers) publicEventType(w http.ResponseWriter, r *http.Request) {
	result, err := h.eventTypes.BySlug(r.Context(), chi.URLParam(r, "slug"))
	eventTypeResponse(w, http.StatusOK, object{"eventType": result}, err)
}

func (h handlers) publicEventAvailability(w http.ResponseWriter, r *http.Request) {
	date, issues := eventtype.AvailabilityDate(r.URL.Query()["date"])
	if len(issues) != 0 {
		validationmiddleware.WriteFailure(w, validationmiddleware.Options{}, issues)
		return
	}
	result, err := h.eventTypes.Availability(r.Context(), chi.URLParam(r, "slug"), date)
	eventTypeResponse(w, http.StatusOK, result, err)
}

func (h handlers) listEventTypeRules(w http.ResponseWriter, r *http.Request, viewer identity) {
	result, err := h.eventTypes.Rules(r.Context(), viewer.UserID)
	eventTypeResponse(w, http.StatusOK, result, err)
}

func (h handlers) setEventTypeRules(w http.ResponseWriter, r *http.Request, viewer identity, rules []eventtype.RuleInput) {
	result, err := h.eventTypes.SetRules(r.Context(), viewer.UserID, rules)
	eventTypeResponse(w, http.StatusOK, result, err)
}

func (h handlers) listEventTypes(w http.ResponseWriter, r *http.Request, viewer identity) {
	result, err := h.eventTypes.List(r.Context(), viewer.UserID, true)
	eventTypeResponse(w, http.StatusOK, result, err)
}

func (h handlers) createEventType(w http.ResponseWriter, r *http.Request, viewer identity, input eventtype.Input) {
	result, err := h.eventTypes.Create(r.Context(), viewer.UserID, input)
	eventTypeResponse(w, http.StatusCreated, result, err)
}

func (h handlers) readEventType(w http.ResponseWriter, r *http.Request, viewer identity) {
	result, err := h.eventTypes.Read(r.Context(), viewer.UserID, chi.URLParam(r, "id"))
	eventTypeResponse(w, http.StatusOK, result, err)
}

func (h handlers) updateEventType(w http.ResponseWriter, r *http.Request, viewer identity, input eventtype.Input) {
	result, err := h.eventTypes.Update(r.Context(), viewer.UserID, chi.URLParam(r, "id"), input)
	eventTypeResponse(w, http.StatusOK, result, err)
}

func (h handlers) deleteEventType(w http.ResponseWriter, r *http.Request, viewer identity) {
	err := h.eventTypes.Delete(r.Context(), viewer.UserID, chi.URLParam(r, "id"))
	eventTypeResponse(w, http.StatusNoContent, nil, err)
}

func eventTypeResponse(w http.ResponseWriter, status int, value any, err error) {
	switch {
	case err == nil && status == http.StatusNoContent:
		w.WriteHeader(status)
	case err == nil:
		httpmiddleware.WriteJSON(w, status, value)
	case errors.Is(err, eventtype.ErrNotFound):
		httpmiddleware.WriteJSON(w, http.StatusNotFound, object{"error": httpmiddleware.ErrorMessage(w, "eventType.notFound", "Event type not found")})
	case errors.Is(err, eventtype.ErrInput):
		httpmiddleware.WriteJSON(w, http.StatusBadRequest, object{"error": httpmiddleware.ErrorMessage(w, "validation.failed", "Validation failed"),
			"errors": []object{{"field": "", "message": "Invalid event type input", "code": "custom"}}})
	case errors.Is(err, eventtype.ErrSlug):
		httpmiddleware.WriteError(w, http.StatusConflict, "eventType.slugTaken", "Event type slug already exists")
	default:
		httpmiddleware.WriteError(w, http.StatusInternalServerError, "server.error.internal", "Internal server error.")
	}
}
