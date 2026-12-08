package app

import (
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"strconv"
	"strings"

	"github.com/go-chi/chi/v5"

	center "github.com/molecule-dev/molecule/go/core/notificationcenter"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/resources/notificationpreferences"
)

const notificationPreferencesSchema = `CREATE TABLE IF NOT EXISTS "notifications_preferences" (
	"userId" UUID PRIMARY KEY NOT NULL, "preferences" JSONB NOT NULL DEFAULT '{}',
	"createdAt" TIMESTAMPTZ NOT NULL, "updatedAt" TIMESTAMPTZ NOT NULL
)`

func (h handlers) mountNotifications(r chi.Router) {
	require := func(next authenticatedHandler) http.HandlerFunc {
		return h.auth.requireWithError(next, func(w http.ResponseWriter) {
			httpmiddleware.WriteJSON(w, http.StatusUnauthorized, object{"error": "Unauthorized"})
		})
	}
	r.Get("/", require(h.listNotifications))
	r.Get("/unread-count", require(h.unreadNotifications))
	r.Get("/preferences", require(h.getNotificationPreferences))
	r.Put("/preferences", require(h.setNotificationPreferences))
	r.Post("/read-all", require(h.readAllNotifications))
	r.Post("/{id}/read", require(h.readNotification))
	r.Delete("/{id}", require(h.deleteNotification))
}

func (h handlers) listNotifications(w http.ResponseWriter, r *http.Request, viewer identity) {
	params := r.URL.Query()
	query := center.Query{Type: params.Get("type")}
	if value, valid := queryNumber(params.Get("limit")); valid {
		query.Limit = int(min(500, max(1, math.Trunc(value))))
	}
	if value, valid := queryNumber(params.Get("offset")); valid {
		query.Offset = int(min(float64(math.MaxInt/2), max(0, math.Trunc(value))))
	}
	if params.Has("read") {
		value := params.Get("read") == "true"
		query.Read = &value
	}
	result, err := h.notifications.GetAll(r.Context(), viewer.UserID, query)
	writeNotificationResult(w, http.StatusOK, result, err)
}

func queryNumber(raw string) (float64, bool) {
	if raw == "" {
		return 0, false
	}
	if strings.TrimSpace(raw) == "" {
		return 0, true
	}
	value, err := strconv.ParseFloat(strings.TrimSpace(raw), 64)
	return value, err == nil && !math.IsNaN(value) && !math.IsInf(value, 0)
}

func (h handlers) unreadNotifications(w http.ResponseWriter, r *http.Request, viewer identity) {
	count, err := h.notifications.GetUnreadCount(r.Context(), viewer.UserID)
	writeNotificationResult(w, http.StatusOK, object{"count": count}, err)
}

func (h handlers) readAllNotifications(w http.ResponseWriter, r *http.Request, viewer identity) {
	err := h.notifications.MarkAllRead(r.Context(), viewer.UserID)
	writeNotificationResult(w, http.StatusNoContent, nil, err)
}

func (h handlers) readNotification(w http.ResponseWriter, r *http.Request, viewer identity) {
	updated, err := h.notifications.MarkRead(r.Context(), viewer.UserID, chi.URLParam(r, "id"))
	writeNotificationMutation(w, updated, err)
}

func (h handlers) deleteNotification(w http.ResponseWriter, r *http.Request, viewer identity) {
	deleted, err := h.notifications.Delete(r.Context(), viewer.UserID, chi.URLParam(r, "id"))
	writeNotificationMutation(w, deleted, err)
}

func (h handlers) getNotificationPreferences(w http.ResponseWriter, r *http.Request, viewer identity) {
	result, err := h.notifications.GetPreferences(r.Context(), viewer.UserID)
	writeNotificationResult(w, http.StatusOK, result, err)
}

func (h handlers) setNotificationPreferences(w http.ResponseWriter, r *http.Request, viewer identity) {
	var body map[string]json.RawMessage
	if !httpmiddleware.ParseJSON(r, w, &body) {
		return
	}
	var patch center.PreferencesPatch
	for field, target := range map[string]**bool{"email": &patch.Email, "push": &patch.Push, "sms": &patch.SMS} {
		if value, present := body[field]; present && (json.Unmarshal(value, target) != nil || *target == nil) {
			writeNotificationResult(w, http.StatusBadRequest, object{"error": "Invalid notification preferences"}, nil)
			return
		}
	}
	if value, present := body["channels"]; present {
		var channels map[string]*bool
		if json.Unmarshal(value, &channels) != nil || channels == nil {
			writeNotificationResult(w, http.StatusBadRequest, object{"error": "Invalid notification preferences"}, nil)
			return
		}
		patch.Channels = make(map[string]bool, len(channels))
		for channel, enabled := range channels {
			if enabled == nil {
				writeNotificationResult(w, http.StatusBadRequest, object{"error": "Invalid notification preferences"}, nil)
				return
			}
			patch.Channels[channel] = *enabled
		}
	}
	err := h.notifications.SetPreferences(r.Context(), viewer.UserID, patch)
	writeNotificationResult(w, http.StatusNoContent, nil, err)
}

func writeNotificationMutation(w http.ResponseWriter, changed bool, err error) {
	if err != nil || changed {
		writeNotificationResult(w, http.StatusNoContent, nil, err)
		return
	}
	writeNotificationResult(w, http.StatusNotFound, object{"error": "Not Found"}, nil)
}

func writeNotificationResult(w http.ResponseWriter, status int, result any, err error) {
	if err != nil {
		httpmiddleware.WriteError(w, http.StatusInternalServerError, "server.error.internal", "Internal server error.")
		return
	}
	if status == http.StatusNoContent {
		w.WriteHeader(status)
		return
	}
	httpmiddleware.WriteJSON(w, status, result)
}

func (h handlers) getNotificationTypePreferences(w http.ResponseWriter, r *http.Request, viewer identity) {
	prefs, err := h.notificationPreferences.Get(r.Context(), viewer.UserID)
	if err != nil {
		httpmiddleware.WriteError(w, http.StatusInternalServerError, "notificationsPreferences.error.loadFailed", "Failed to load notification preferences")
		return
	}
	httpmiddleware.WriteJSON(w, http.StatusOK, object{"preferences": prefs})
}

func (h handlers) updateNotificationTypePreferences(w http.ResponseWriter, r *http.Request, viewer identity) {
	var raw json.RawMessage
	if !httpmiddleware.ParseJSONValue(r, w, &raw) {
		return
	}
	var body map[string]json.RawMessage
	if json.Unmarshal(raw, &body) != nil || body == nil {
		invalidNotificationPreferences(w)
		return
	}
	patch, err := notificationpreferences.ParsePatch(body)
	if err == nil {
		result, err := h.notificationPreferences.Update(r.Context(), viewer.UserID, patch)
		if err == nil {
			httpmiddleware.WriteJSON(w, http.StatusOK, object{"preferences": result})
			return
		}
		if !errors.Is(err, notificationpreferences.ErrInvalidPatch) {
			httpmiddleware.WriteError(w, http.StatusInternalServerError, "notificationsPreferences.error.updateFailed", "Failed to update notification preferences")
			return
		}
	}
	invalidNotificationPreferences(w)
}

func invalidNotificationPreferences(w http.ResponseWriter) {
	httpmiddleware.WriteError(w, http.StatusBadRequest, "notificationsPreferences.error.validationFailed", "Invalid notification preferences payload")
}
