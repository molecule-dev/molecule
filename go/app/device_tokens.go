package app

import (
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
)

func (h handlers) authorizeDeviceTokens(w http.ResponseWriter, r *http.Request, viewer identity) (string, bool) {
	id := chi.URLParam(r, "id")
	active, err := h.store.activeDevice(r.Context(), viewer.UserID, id)
	if err != nil {
		deviceTokenError(w, http.StatusInternalServerError, "lookupFailed", "Could not verify the device.")
		return "", false
	}
	if !active {
		unauthorized(w)
		return "", false
	}
	return id, true
}

func deviceTokenError(w http.ResponseWriter, status int, suffix, message string) {
	httpmiddleware.WriteError(w, status, "deviceAuthToken.error."+suffix, message)
}

func (h handlers) createDeviceToken(w http.ResponseWriter, r *http.Request, viewer identity) {
	device, ok := h.authorizeDeviceTokens(w, r, viewer)
	if !ok {
		return
	}
	var input struct {
		Scopes    []string
		ExpiresAt *time.Time `json:"expires_at"`
	}
	if !httpmiddleware.ParseJSON(r, w, &input) {
		return
	}
	if len(input.Scopes) > 64 || input.ExpiresAt != nil && !input.ExpiresAt.After(h.clock()) {
		deviceTokenError(w, http.StatusBadRequest, "invalidInput", "Invalid credential scope or expiry.")
		return
	}
	for _, scope := range input.Scopes {
		if scope == "" || len(scope) > 128 || strings.TrimSpace(scope) != scope {
			deviceTokenError(w, http.StatusBadRequest, "invalidInput", "Invalid credential scope.")
			return
		}
	}
	item, token, err := h.deviceTokens.Issue(r.Context(), device, input.Scopes, input.ExpiresAt)
	if err != nil {
		deviceTokenError(w, http.StatusInternalServerError, "createFailed", "Could not create the device token.")
		return
	}
	httpmiddleware.WriteJSON(w, http.StatusCreated, object{"deviceToken": item, "token": token})
}

func (h handlers) listDeviceTokens(w http.ResponseWriter, r *http.Request, viewer identity) {
	device, ok := h.authorizeDeviceTokens(w, r, viewer)
	if !ok {
		return
	}
	items, err := h.deviceTokens.List(r.Context(), device)
	if err != nil {
		deviceTokenError(w, http.StatusInternalServerError, "listFailed", "Could not list device tokens.")
		return
	}
	httpmiddleware.WriteJSON(w, http.StatusOK, object{"items": items, "total": len(items)})
}

func (h handlers) revokeDeviceToken(w http.ResponseWriter, r *http.Request, viewer identity) {
	device, ok := h.authorizeDeviceTokens(w, r, viewer)
	if !ok {
		return
	}
	found, err := h.deviceTokens.Revoke(r.Context(), device, chi.URLParam(r, "tokenID"))
	if err != nil {
		deviceTokenError(w, http.StatusInternalServerError, "revokeFailed", "Could not revoke the device token.")
		return
	}
	if !found {
		deviceTokenError(w, http.StatusNotFound, "notFound", "Device token not found.")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h handlers) rotateDeviceToken(w http.ResponseWriter, r *http.Request, viewer identity) {
	device, ok := h.authorizeDeviceTokens(w, r, viewer)
	if !ok {
		return
	}
	item, token, found, err := h.deviceTokens.Rotate(r.Context(), device, chi.URLParam(r, "tokenID"))
	if err != nil {
		deviceTokenError(w, http.StatusInternalServerError, "rotateFailed", "Could not rotate the device token.")
		return
	}
	if !found {
		deviceTokenError(w, http.StatusNotFound, "notFound", "Device token not found.")
		return
	}
	httpmiddleware.WriteJSON(w, http.StatusCreated, object{"deviceToken": item, "token": token})
}
