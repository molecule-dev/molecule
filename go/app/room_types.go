package app

import (
	"encoding/json"
	"errors"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/roomtype"
)

var roomTypeSchema = []string{
	`CREATE TABLE IF NOT EXISTS "room_types" (
		"id" UUID PRIMARY KEY NOT NULL, "propertyId" TEXT NOT NULL, "name" TEXT NOT NULL, "description" TEXT,
		"capacity" INTEGER NOT NULL CHECK ("capacity" >= 1), "baseRateCents" INTEGER NOT NULL CHECK ("baseRateCents" >= 0),
		"currency" TEXT NOT NULL, "amenities" JSONB, "photos" JSONB,
		"totalUnits" INTEGER NOT NULL DEFAULT 0 CHECK ("totalUnits" >= 0), "active" BOOLEAN NOT NULL DEFAULT TRUE,
		"metadata" JSONB, "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
		"updatedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
	)`,
	`CREATE INDEX IF NOT EXISTS "idx_room_types_propertyId" ON "room_types" ("propertyId")`,
	`CREATE INDEX IF NOT EXISTS "idx_room_types_active" ON "room_types" ("active")`,
	`CREATE INDEX IF NOT EXISTS "idx_room_types_capacity" ON "room_types" ("capacity")`,
}

func (h handlers) mountRoomTypes(r chi.Router) {
	require := func(next func(http.ResponseWriter, *http.Request, *roomtype.Editor)) http.HandlerFunc {
		return h.auth.requireWithError(func(w http.ResponseWriter, r *http.Request, viewer identity) {
			editor, err := h.roomTypes.SessionEditor(r.Context(), viewer.Claims)
			if err != nil {
				roomTypeResponse(w, 0, nil, err, "", "")
				return
			}
			next(w, r, editor)
		}, func(w http.ResponseWriter) {
			httpmiddleware.WriteError(w, http.StatusUnauthorized, "roomType.error.unauthorized", "Unauthorized")
		})
	}
	r.Get("/room-types", h.listRoomTypes)
	r.Get("/room-types/{id}", h.readRoomType)
	r.Post("/room-types", require(h.createRoomType))
	r.Patch("/room-types/{id}", require(h.updateRoomType))
	r.Delete("/room-types/{id}", require(h.deleteRoomType))
}

func (h handlers) listRoomTypes(w http.ResponseWriter, r *http.Request) {
	params := r.URL.Query()
	page, _ := decimalPrefix(params.Get("page"))
	limit, _ := decimalPrefix(params.Get("limit"))
	var propertyID string
	if len(params["propertyId"]) == 1 {
		propertyID = params.Get("propertyId")
	}
	query := roomtype.Query{PropertyID: propertyID, ActiveOnly: len(params["activeOnly"]) == 1 && params.Get("activeOnly") != "false", Page: page, Limit: limit}
	if capacity, valid := decimalPrefix(params.Get("minCapacity")); valid {
		query.MinCapacity = &capacity
	}
	result, err := h.roomTypes.List(r.Context(), query)
	roomTypeResponse(w, http.StatusOK, result, err, "listFailed", "Failed to list room types")
}

func (h handlers) readRoomType(w http.ResponseWriter, r *http.Request) {
	result, err := h.roomTypes.Read(r.Context(), chi.URLParam(r, "id"))
	roomTypeResponse(w, http.StatusOK, result, err, "readFailed", "Failed to read room type")
}

func (h handlers) createRoomType(w http.ResponseWriter, r *http.Request, editor *roomtype.Editor) {
	var input roomtype.Create
	const invalid = "Invalid room-type payload"
	if !parseRoomType(w, r, &input, invalid) {
		return
	}
	result, err := editor.Create(r.Context(), input)
	if roomTypeValidation(w, err, invalid) {
		return
	}
	roomTypeResponse(w, http.StatusCreated, result, err, "createFailed", "Failed to create room type")
}

func (h handlers) updateRoomType(w http.ResponseWriter, r *http.Request, editor *roomtype.Editor) {
	var input roomtype.Input
	if !parseRoomType(w, r, &input, "") {
		return
	}
	result, err := editor.Update(r.Context(), chi.URLParam(r, "id"), input)
	roomTypeResponse(w, http.StatusOK, result, err, "updateFailed", "Failed to update room type")
}

func (h handlers) deleteRoomType(w http.ResponseWriter, r *http.Request, editor *roomtype.Editor) {
	err := editor.Delete(r.Context(), chi.URLParam(r, "id"))
	roomTypeResponse(w, http.StatusNoContent, nil, err, "deleteFailed", "Failed to delete room type")
}

func parseRoomType(w http.ResponseWriter, r *http.Request, input any, fallback string) bool {
	var raw json.RawMessage
	if !httpmiddleware.ParseJSON(r, w, &raw) {
		return false
	}
	if err := json.Unmarshal(raw, input); err != nil {
		var field *json.UnmarshalTypeError
		failure := roomtype.ErrFields
		if errors.As(err, &field) {
			switch field.Field {
			case "capacity":
				failure = roomtype.ErrCapacity
			case "baseRateCents":
				failure = roomtype.ErrRate
			case "totalUnits":
				failure = roomtype.ErrUnits
			}
		}
		roomTypeValidation(w, failure, fallback)
		return false
	}
	return true
}

func roomTypeResponse(w http.ResponseWriter, status int, value any, err error, key, message string) {
	if roomTypeValidation(w, err, "") {
		return
	}
	switch {
	case err == nil && status == http.StatusNoContent:
		w.WriteHeader(status)
	case err == nil:
		httpmiddleware.WriteJSON(w, status, value)
	case errors.Is(err, roomtype.ErrForbidden):
		httpmiddleware.WriteError(w, http.StatusForbidden, "roomType.error.forbidden", "Admin access required to manage room types")
	case errors.Is(err, roomtype.ErrNotFound):
		httpmiddleware.WriteError(w, http.StatusNotFound, "roomType.error.notFound", "Room type not found")
	default:
		httpmiddleware.WriteError(w, http.StatusInternalServerError, "roomType.error."+key, message)
	}
}

func roomTypeValidation(w http.ResponseWriter, err error, fallback string) bool {
	var key, message string
	switch {
	case errors.Is(err, roomtype.ErrFields):
		key, message = "fieldsRequired", "Invalid room-type payload"
	case errors.Is(err, roomtype.ErrCapacity):
		key, message = "invalidCapacity", "capacity must be a positive number"
	case errors.Is(err, roomtype.ErrRate):
		key, message = "invalidRate", "baseRateCents must be a non-negative number"
	case errors.Is(err, roomtype.ErrUnits):
		key, message = "invalidTotalUnits", "totalUnits must be a non-negative number"
	default:
		return false
	}
	if fallback != "" {
		message = fallback
	}
	httpmiddleware.WriteError(w, http.StatusBadRequest, "roomType.error."+key, message)
	return true
}
