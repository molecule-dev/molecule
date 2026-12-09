package resource

import (
	"context"
	"errors"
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
	var tagged interface {
		error
		StatusCode() int
		ErrorKey() string
	}
	if errors.As(err, &tagged) {
		status, key := tagged.StatusCode(), tagged.ErrorKey()
		if status >= 400 && status <= 599 && key != "" {
			message := tagged.Error()
			if message == "" {
				message = fallback.Message
			}
			if log != nil {
				log.Log(ctx, logger.Warn, "resource reported a public error", logger.Field{Key: "errorKey", Value: key})
			}
			return Response{StatusCode: status, Body: httpmiddleware.ErrorBody{Error: message, ErrorKey: key}}
		}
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
