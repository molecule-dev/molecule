package resource

import (
	"context"
	"net/http"

	"github.com/molecule-dev/molecule/go/core/logger"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
)

// ErrorFallback is the public response for an unexpected resource error.
type ErrorFallback struct {
	Status   int
	Message  string
	ErrorKey string
}

// RespondError preserves explicit, public Molecule errors and reports other
// failures using the caller's sanitized fallback.
func RespondError(ctx context.Context, log logger.Logger, err error, fallback ErrorFallback) Response {
	if tagged, ok := httpmiddleware.ClassifyTaggedError(err); ok {
		if tagged.Body.Error == "" {
			tagged.Body.Error = fallback.Message
		}
		if log != nil {
			log.Log(ctx, logger.Warn, "resource reported a public error", logger.Field{Key: "errorKey", Value: tagged.Body.ErrorKey})
		}
		return Response{StatusCode: tagged.Status, Body: tagged.Body}
	}
	if fallback.Status < 400 || fallback.Status > 599 {
		fallback.Status = http.StatusInternalServerError
	}
	if fallback.Message == "" {
		fallback.Message = "Unknown error."
	}
	if fallback.ErrorKey == "" {
		fallback.ErrorKey = "resource.error.unknownError"
	}
	if log != nil {
		log.Log(ctx, logger.Error, "resource request failed", logger.Field{Key: "errorKey", Value: fallback.ErrorKey})
	}
	return Response{StatusCode: fallback.Status, Body: httpmiddleware.ErrorBody{Error: fallback.Message, ErrorKey: fallback.ErrorKey}}
}

// WriteRespondError writes the classified error response directly to an HTTP response writer.
func WriteRespondError(w http.ResponseWriter, r *http.Request, log logger.Logger, err error, fallback ErrorFallback) {
	ctx := context.Background()
	if r != nil {
		ctx = r.Context()
	}
	response := RespondError(ctx, log, err, fallback)
	httpmiddleware.WriteJSON(w, response.StatusCode, response.Body)
}
