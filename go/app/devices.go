package app

import (
	"encoding/json"
	"net/http"
	"strconv"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/molecule-dev/molecule/go/core/logger"
	"github.com/molecule-dev/molecule/go/core/pushnotifications"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	deviceresource "github.com/molecule-dev/molecule/go/resources/device"
)

func deviceError(w http.ResponseWriter, status int, suffix, message string) {
	httpmiddleware.WriteError(w, status, "device.error."+suffix, message)
}

func (h handlers) devicePushPublicKey(w http.ResponseWriter, r *http.Request) {
	const message = "Push notifications are not configured on this server."
	provider, ok := pushnotifications.GetProvider(h.registry)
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
		deviceError(w, http.StatusBadRequest, "badRequest", "Bad request.")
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
	if err != nil || device == nil {
		unauthorized(w)
		return
	}
	httpmiddleware.WriteJSON(w, http.StatusOK, object{"props": device})
}

func (h handlers) updateDevice(w http.ResponseWriter, r *http.Request, session identity) {
	id := chi.URLParam(r, "id")
	existing, err := h.store.devicesService.ExistsForUser(r.Context(), session.UserID, id)
	if err != nil || !existing {
		unauthorized(w)
		return
	}
	var raw json.RawMessage
	if !httpmiddleware.ParseJSON(r, w, &raw) {
		return
	}
	const invalidUpdate = "Bad request."
	input, err := deviceresource.ParseUpdate(raw)
	if err != nil {
		deviceError(w, http.StatusBadRequest, "badRequest", invalidUpdate)
		return
	}
	now := h.clock().UTC()
	fields, props := object{"updatedAt": now}, object{"updatedAt": resourcewire.Time(now)}
	if input.Name != nil {
		fields["name"], props["name"] = *input.Name, *input.Name
	}
	if input.PushPlatform != nil {
		fields["pushPlatform"], props["pushPlatform"] = *input.PushPlatform, *input.PushPlatform
	}
	if len(input.PushSubscription) > 0 {
		props["pushSubscription"] = input.PushSubscription
		if string(input.PushSubscription) == "null" {
			fields["pushSubscription"] = nil
		} else {
			fields["pushSubscription"] = string(input.PushSubscription)
		}
	}
	if input.HasPushSubscription != nil {
		fields["hasPushSubscription"], props["hasPushSubscription"] = *input.HasPushSubscription, *input.HasPushSubscription
	}
	device, err := h.store.updateOwned(r.Context(), "devices", `"id"`, id, session.UserID, fields)
	if err != nil {
		deviceError(w, http.StatusBadRequest, "badRequest", invalidUpdate)
		return
	}
	if device == nil {
		deviceError(w, http.StatusNotFound, "notFound", "Not found.")
		return
	}
	if len(input.PushSubscription) > 0 || input.HasPushSubscription != nil {
		h.store.devicesService.RecordPushUpdate(r.Context(), id, input.HasPushSubscription)
	}
	httpmiddleware.WriteJSON(w, http.StatusOK, object{"props": props})
}

func (h handlers) deleteDevice(w http.ResponseWriter, r *http.Request, session identity) {
	id := chi.URLParam(r, "id")
	existing, err := h.store.devicesService.ExistsForUser(r.Context(), session.UserID, id)
	if err != nil || !existing {
		unauthorized(w)
		return
	}
	deleted, err := h.store.deleteDevice(r.Context(), session.UserID, id)
	if err != nil {
		deviceError(w, http.StatusBadRequest, "badRequest", "Bad request.")
		return
	}
	if !deleted {
		deviceError(w, http.StatusNotFound, "notFound", "Not found.")
		return
	}
	if id == session.DeviceID {
		h.auth.clear(w)
	}
	h.store.devicesService.RecordDeletion(r.Context(), id)
	httpmiddleware.WriteJSON(w, http.StatusOK, object{"props": object{"id": id}})
}
