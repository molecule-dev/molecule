package app

import (
	"encoding/json"
	"net/http"

	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	validationmiddleware "github.com/molecule-dev/molecule/go/middleware/validation"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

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
