package app

import (
	"encoding/json"
	"net/http"
	"net/url"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	validationmiddleware "github.com/molecule-dev/molecule/go/middleware/validation"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

func resourceReference(r *http.Request) (kind, id string) {
	return resourcePathParameter(r, "resourceType"), resourcePathParameter(r, "resourceId")
}

func resourcePathParameter(r *http.Request, key string) string {
	value := chi.URLParam(r, key)
	if r.URL.RawPath != "" {
		value, _ = url.PathUnescape(value)
	}
	return value
}

func parseResourceBody[T any](w http.ResponseWriter, r *http.Request, key string, decode func(json.RawMessage) (T, []validation.Issue)) (T, bool) {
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
	httpmiddleware.WriteError(w, http.StatusBadRequest, key, strings.Join(messages, ", "))
	return input, false
}

func validatedResourceBody[T any](authenticate func(authenticatedHandler) http.HandlerFunc, decode func(json.RawMessage) (T, []validation.Issue),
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
