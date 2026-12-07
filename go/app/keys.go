package app

import (
	"crypto/rand"
	"encoding/base64"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
)

func keyError(w http.ResponseWriter, status int, suffix, message string) {
	httpmiddleware.WriteError(w, status, "apiKey.error."+suffix, message)
}

func (h handlers) listKeys(w http.ResponseWriter, r *http.Request, session identity) {
	keys, err := h.store.keys(r.Context(), session.UserID)
	if err != nil {
		keyError(w, http.StatusInternalServerError, "listFailed", "Could not list API keys.")
		return
	}
	httpmiddleware.WriteJSON(w, http.StatusOK, object{"items": keys, "total": len(keys)})
}

func (h handlers) createKey(w http.ResponseWriter, r *http.Request, session identity) {
	var input struct {
		Name   string   `json:"name"`
		Scopes []string `json:"scopes"`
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
	if input.Scopes == nil {
		input.Scopes = []string{}
	}
	random := [32]byte{}
	rand.Read(random[:])
	token := "sk_" + base64.RawURLEncoding.EncodeToString(random[:])
	key, err := h.store.saveKey(r.Context(), session.UserID, input.Name, token, input.Scopes, h.clock().UTC())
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
	revoked, err := h.store.revokeKey(r.Context(), session.UserID, id, h.clock().UTC())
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
