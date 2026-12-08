package app

import (
	"encoding/json"
	"net/http"
	"strconv"
	"time"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"
	"github.com/molecule-dev/molecule/go/core/logger"
	"github.com/molecule-dev/molecule/go/core/pushnotifications"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
)

func deviceError(w http.ResponseWriter, status int, suffix, message string) {
	httpmiddleware.WriteError(w, status, "device.error."+suffix, message)
}

func (h handlers) devicePushPublicKey(w http.ResponseWriter, r *http.Request) {
	const message = "Push notifications are not configured on this server."
	provider, ok := bond.Get[pushnotifications.Provider](h.registry, pushnotifications.Category)
	if !ok {
		deviceError(w, http.StatusNotFound, "pushNotConfigured", message)
		return
	}
	publicKey, err := pushnotifications.FetchPublicKey(r.Context(), provider)
	if err != nil {
		if log, ok := bond.Get[logger.Logger](h.registry, logger.Category); ok {
			log.Log(r.Context(), logger.Error, "Device push provider could not fetch its public key")
		}
	}
	if err != nil || publicKey == "" {
		deviceError(w, http.StatusServiceUnavailable, "pushNotConfigured", message)
		return
	}
	httpmiddleware.WriteJSON(w, http.StatusOK, object{"publicKey": publicKey})
}

func (h handlers) listDevices(w http.ResponseWriter, r *http.Request, session identity) {
	query := r.URL.Query()
	order, direction := "updatedAt", "DESC"
	if query.Get("orderBy") == "createdAt" {
		order = "createdAt"
	}
	if query.Get("orderDirection") == "asc" {
		direction = "ASC"
	}
	limit := 100
	if value, err := strconv.Atoi(query.Get("limit")); err == nil && value != 0 {
		limit = min(500, max(1, value))
	}
	var filters []dateFilter
	for _, cursor := range []struct{ name, operator string }{{"before", "<"}, {"after", ">"}} {
		for _, field := range []string{"createdAt", "updatedAt"} {
			raw := query.Get(cursor.name + "[" + field + "]")
			if raw == "" {
				continue
			}
			value, err := time.Parse(time.RFC3339Nano, raw)
			if err != nil {
				deviceError(w, http.StatusBadRequest, "badRequest", "Invalid pagination cursor.")
				return
			}
			filters = append(filters, dateFilter{field, cursor.operator, value.UTC()})
		}
	}
	items, err := h.store.devices(r.Context(), session.UserID, order, direction, limit, filters)
	if err != nil {
		deviceError(w, http.StatusInternalServerError, "queryFailed", "Could not read the devices.")
		return
	}
	for i, item := range items {
		if item["id"] == session.DeviceID {
			item["isCurrent"] = true
			copy(items[1:i+1], items[:i])
			items[0] = item
			break
		}
	}
	httpmiddleware.WriteJSON(w, http.StatusOK, items)
}

func (h handlers) readDevice(w http.ResponseWriter, r *http.Request, session identity) {
	device, err := h.store.device(r.Context(), session.UserID, chi.URLParam(r, "id"))
	if err != nil {
		deviceError(w, http.StatusInternalServerError, "readFailed", "Could not read the device.")
		return
	}
	if device == nil {
		unauthorized(w)
		return
	}
	httpmiddleware.WriteJSON(w, http.StatusOK, object{"props": device})
}

func (h handlers) updateDevice(w http.ResponseWriter, r *http.Request, session identity) {
	id := chi.URLParam(r, "id")
	existing, err := h.store.device(r.Context(), session.UserID, id)
	if err != nil {
		deviceError(w, http.StatusInternalServerError, "updateFailed", "Could not update the device.")
		return
	}
	if existing == nil {
		unauthorized(w)
		return
	}
	var input struct {
		Name                *string         `json:"name"`
		PushPlatform        *string         `json:"pushPlatform"`
		PushSubscription    json.RawMessage `json:"pushSubscription"`
		HasPushSubscription *bool           `json:"hasPushSubscription"`
	}
	if !httpmiddleware.ParseJSON(r, w, &input) {
		return
	}
	fields := object{"updatedAt": h.clock().UTC()}
	if input.Name != nil {
		if utf8.RuneCountInString(*input.Name) > 255 {
			deviceError(w, http.StatusBadRequest, "badRequest", "Invalid device name.")
			return
		}
		fields["name"] = *input.Name
	}
	if input.PushPlatform != nil {
		fields["pushPlatform"] = *input.PushPlatform
	}
	if len(input.PushSubscription) > 0 {
		var subscription object
		if err = json.Unmarshal(input.PushSubscription, &subscription); err != nil {
			deviceError(w, http.StatusBadRequest, "badRequest", "Invalid push subscription.")
			return
		}
		fields["pushSubscription"] = string(input.PushSubscription)
	}
	if input.HasPushSubscription != nil {
		fields["hasPushSubscription"] = *input.HasPushSubscription
	}
	device, err := h.store.updateOwned(r.Context(), "devices", deviceColumns, id, session.UserID, fields)
	if err != nil {
		deviceError(w, http.StatusInternalServerError, "updateFailed", "Could not update the device.")
		return
	}
	if device == nil {
		deviceError(w, http.StatusNotFound, "notFound", "Device not found.")
		return
	}
	httpmiddleware.WriteJSON(w, http.StatusOK, object{"props": device})
}

func (h handlers) deleteDevice(w http.ResponseWriter, r *http.Request, session identity) {
	id := chi.URLParam(r, "id")
	if !isID(id) {
		unauthorized(w)
		return
	}
	deleted, err := h.store.deleteDevice(r.Context(), session.UserID, id)
	if err != nil {
		deviceError(w, http.StatusInternalServerError, "deleteFailed", "Could not delete the device.")
		return
	}
	if !deleted {
		unauthorized(w)
		return
	}
	if id == session.DeviceID {
		h.auth.clear(w)
	}
	httpmiddleware.WriteJSON(w, http.StatusOK, object{"props": object{"id": id}})
}
