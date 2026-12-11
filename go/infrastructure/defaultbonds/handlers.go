package defaultbonds

import (
	"context"
	"errors"
	"fmt"
	"net/http"

	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/logger"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

// RequireUser reads the authenticated user ID or writes a 401 JSON error response.
func RequireUser(w http.ResponseWriter, r *http.Request, userID func(*http.Request) string) (string, bool) {
	if userID != nil {
		if id := userID(r); id != "" {
			return id, true
		}
	}
	httpmiddleware.WriteJSON(w, http.StatusUnauthorized, map[string]string{
		"error": httpmiddleware.ErrorMessage(w, "auth.unauthorized", "Unauthorized"),
	})
	return "", false
}

// RequireAuth returns middleware that rejects requests lacking an authenticated user ID with 401.
func RequireAuth(userID func(*http.Request) string) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if _, ok := RequireUser(w, r, userID); !ok {
				return
			}
			next.ServeHTTP(w, r)
		})
	}
}

// GetParamID reads a route parameter, defaulting to "id".
func GetParamID(r *http.Request, name string) string {
	if name == "" {
		name = "id"
	}
	return r.PathValue(name)
}

// RequireOwnership fetches a row by ID and checks that row["owner_id"] matches userID.
// Missing rows and rows owned by another user both return (nil, false) to prevent IDOR enumeration.
func RequireOwnership(ctx context.Context, store database.DataStore, table, id, userID string) (database.Record, bool) {
	return requireColumnOwnership(ctx, store, table, id, "owner_id", userID)
}

// RequireUserOwnership fetches a row by ID and checks that row["user_id"] matches userID.
// Missing rows and rows owned by another user both return (nil, false) to prevent IDOR enumeration.
func RequireUserOwnership(ctx context.Context, store database.DataStore, table, id, userID string) (database.Record, bool) {
	return requireColumnOwnership(ctx, store, table, id, "user_id", userID)
}

func requireColumnOwnership(ctx context.Context, store database.DataStore, table, id, column, userID string) (database.Record, bool) {
	if store == nil || id == "" || userID == "" {
		return nil, false
	}
	row, err := store.FindByID(ctx, table, id)
	if err != nil || row == nil {
		return nil, false
	}
	if resourcewire.ID(row[column]) != userID {
		return nil, false
	}
	return row, true
}

// ValidationError writes the standard 400 JSON response carrying validation issues.
func ValidationError(w http.ResponseWriter, issues any) {
	httpmiddleware.WriteJSON(w, http.StatusBadRequest, map[string]any{
		"error":  httpmiddleware.ErrorMessage(w, "validation.failed", "Validation failed"),
		"issues": issues,
	})
}

// InternalError logs the underlying error and writes a generic 500 JSON response.
func InternalError(w http.ResponseWriter, r *http.Request, log logger.Logger, err error) {
	if err == nil {
		err = errors.New("internalError() called without an underlying cause")
	}
	if log != nil {
		ctx := context.Background()
		if r != nil {
			ctx = r.Context()
		}
		log.Log(ctx, logger.Error, err.Error())
	}
	httpmiddleware.WriteJSON(w, http.StatusInternalServerError, map[string]string{
		"error": httpmiddleware.ErrorMessage(w, "errors.internalServer", "Internal server error"),
	})
}

// ValidateIDParam checks that a route :id parameter is a non-empty string.
func ValidateIDParam(value string) (string, []validation.Issue) {
	if value == "" {
		return "", []validation.Issue{{
			Field:   "id",
			Code:    "too_small",
			Message: "Too small: expected string to have >=1 characters",
		}}
	}
	return value, nil
}

// ValidateUUIDParam checks that a route :id parameter is a valid UUID.
func ValidateUUIDParam(value string) (string, []validation.Issue) {
	if !validation.IsRFC9562UUID(value) {
		return "", []validation.Issue{{
			Field:   "id",
			Code:    "invalid_format",
			Message: "Invalid UUID",
		}}
	}
	return value, nil
}

type statusRecorder struct {
	http.ResponseWriter
	status int
}

func (r *statusRecorder) Unwrap() http.ResponseWriter { return r.ResponseWriter }

func (r *statusRecorder) WriteHeader(code int) {
	if r.status == 0 {
		r.status = code
	}
	r.ResponseWriter.WriteHeader(code)
}

func (r *statusRecorder) Write(p []byte) (int, error) {
	if r.status == 0 {
		r.status = http.StatusOK
	}
	return r.ResponseWriter.Write(p)
}

// TrackAuthEvent emits an analytics event and structured log entry after an
// auth-related route finishes. Successes (2xx/3xx) track analytics and log info;
// client failures (4xx) log warn.
func TrackAuthEvent(registry *bond.Registry, eventName string, userID func(*http.Request) string) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			rec := &statusRecorder{ResponseWriter: w}
			next.ServeHTTP(rec, r)
			status := rec.status
			if status == 0 {
				status = http.StatusOK
			}
			var id string
			if userID != nil {
				id = userID(r)
			} else {
				id = r.PathValue("id")
			}
			idDisplay := id
			if idDisplay == "" {
				idDisplay = "-"
			}
			log, _ := bond.Get[logger.Logger](registry, logger.Category)
			if status >= 200 && status < 400 {
				props := analytics.Properties{"method": r.Method}
				if id != "" {
					props["userId"] = id
				}
				_ = analytics.Track(r.Context(), registry, analytics.Event{
					Name:       eventName,
					Properties: props,
				})
				if log != nil {
					log.Log(r.Context(), logger.Info, fmt.Sprintf("[auth] %s method=%s userId=%s status=%d", eventName, r.Method, idDisplay, status))
				}
			} else if status >= 400 && status < 500 {
				if log != nil {
					log.Log(r.Context(), logger.Warn, fmt.Sprintf("[auth] %s failed method=%s userId=%s status=%d", eventName, r.Method, idDisplay, status))
				}
			}
		})
	}
}
