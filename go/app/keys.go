package app

import (
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
)

func keyError(w http.ResponseWriter, status int, suffix, message string) {
	httpmiddleware.WriteError(w, status, "apiKey.error."+suffix, message)
}

func (h handlers) listKeys(w http.ResponseWriter, r *http.Request, session identity) {
	keys, err := h.apiKeys.List(r.Context(), session.UserID)
	if err != nil {
		keyError(w, http.StatusInternalServerError, "listFailed", "Could not list API keys.")
		return
	}
	httpmiddleware.WriteJSON(w, http.StatusOK, object{"items": keys, "total": len(keys)})
}

func (h handlers) createKey(w http.ResponseWriter, r *http.Request, session identity) {
	var input struct {
		Name      string     `json:"name"`
		Scopes    []string   `json:"scopes"`
		ExpiresAt *time.Time `json:"expires_at"`
	}
	if !httpmiddleware.ParseJSON(r, w, &input) {
		return
	}
	input.Name = strings.TrimSpace(input.Name)
	if input.Name == "" || len(input.Name) > 255 || len(input.Scopes) > 64 {
		keyError(w, http.StatusBadRequest, "invalidInput", "Invalid API key name or scopes.")
		return
	}
	for _, scope := range input.Scopes {
		if scope == "" || len(scope) > 128 || strings.TrimSpace(scope) != scope {
			keyError(w, http.StatusBadRequest, "invalidInput", "Invalid API key scope.")
			return
		}
	}
	if input.ExpiresAt != nil && !input.ExpiresAt.After(h.clock()) {
		keyError(w, http.StatusBadRequest, "invalidInput", "API key expiry must be in the future.")
		return
	}
	key, token, err := h.apiKeys.Issue(r.Context(), session.UserID, input.Name, input.Scopes, input.ExpiresAt)
	if err != nil {
		keyError(w, http.StatusInternalServerError, "createFailed", "Could not create the API key.")
		return
	}
	httpmiddleware.WriteJSON(w, http.StatusCreated, object{"key": key, "token": token})
}

func (h handlers) deleteKey(w http.ResponseWriter, r *http.Request, session identity) {
	id := chi.URLParam(r, "id")
	if !isID(id) {
		keyError(w, http.StatusNotFound, "notFound", "API key not found.")
		return
	}
	revoked, err := h.apiKeys.Revoke(r.Context(), session.UserID, id)
	if err != nil {
		keyError(w, http.StatusInternalServerError, "revokeFailed", "Could not revoke the API key.")
		return
	}
	if !revoked {
		keyError(w, http.StatusNotFound, "notFound", "API key not found.")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h handlers) rotateKey(w http.ResponseWriter, r *http.Request, session identity) {
	key, token, found, err := h.apiKeys.Rotate(r.Context(), session.UserID, chi.URLParam(r, "id"))
	if err != nil {
		keyError(w, http.StatusInternalServerError, "rotateFailed", "Could not rotate the API key.")
		return
	}
	if !found {
		keyError(w, http.StatusNotFound, "notFound", "API key not found.")
		return
	}
	httpmiddleware.WriteJSON(w, http.StatusCreated, object{"key": key, "token": token})
}
