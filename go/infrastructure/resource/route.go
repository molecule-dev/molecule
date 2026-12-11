package resource

import (
	"context"
	"net/http"
	"strings"

	"github.com/molecule-dev/molecule/go/core/logger"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

// DefaultMaxListLimit is the conventional maximum page size for resource routes.
const DefaultMaxListLimit = 100

// ParamID reads a route identifier. An empty name defaults to id.
func ParamID(request *http.Request, name string) string {
	if name == "" {
		name = "id"
	}
	return request.PathValue(name)
}

// ValidateParamID checks that a route identifier is a non-empty string,
// matching the published idParamSchema contract.
func ValidateParamID(value string) (string, []validation.Issue) {
	if value == "" {
		return "", []validation.Issue{{
			Field:   "id",
			Code:    "too_small",
			Message: "Too small: expected string to have >=1 characters",
		}}
	}
	return value, nil
}

// QueryString returns a single non-empty trimmed query value.
func QueryString(value string) (string, bool) {
	value = strings.TrimFunc(value, validation.JavaScriptWhitespace)
	return value, value != ""
}

// QueryLimit reads and clamps a decimal page size. A zero maximum uses the default.
func QueryLimit(value string, maximum int) (int, bool) {
	number, valid := validation.QueryDecimalPrefixValue(value)
	if !valid {
		return 0, false
	}
	if maximum <= 0 {
		maximum = DefaultMaxListLimit
	}
	return min(max(1, number), maximum), true
}

// QueryOffset reads and clamps a decimal page offset.
func QueryOffset(value string) (int, bool) {
	number, valid := validation.QueryDecimalPrefixValue(value)
	return max(0, number), valid
}

// RequireUser reads the signed-in user ID from the request or writes a 401
// JSON error response when no authenticated user is present.
func RequireUser(w http.ResponseWriter, r *http.Request, userID func(*http.Request) string) (string, bool) {
	if userID == nil {
		httpmiddleware.WriteJSON(w, http.StatusUnauthorized, map[string]string{
			"error": httpmiddleware.ErrorMessage(w, "resource.error.unauthorized", "Unauthorized."),
		})
		return "", false
	}
	if id := userID(r); id != "" {
		return id, true
	}
	httpmiddleware.WriteJSON(w, http.StatusUnauthorized, map[string]string{
		"error": httpmiddleware.ErrorMessage(w, "resource.error.unauthorized", "Unauthorized."),
	})
	return "", false
}

// AuthenticateRoute protects a resource handler using the app's authenticated
// user extractor. A missing extractor or user returns the public 401 response.
func AuthenticateRoute(userID func(*http.Request) string) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if userID == nil || userID(r) == "" {
				SendUnauthorized(w)
				return
			}
			next.ServeHTTP(w, r)
		})
	}
}

// SendError writes a translated JSON error response (`{ error, errorKey }`).
func SendError(w http.ResponseWriter, status int, key, fallback string) {
	httpmiddleware.WriteError(w, status, key, fallback)
}

// SendUnauthorized writes the standard 401 JSON error response.
func SendUnauthorized(w http.ResponseWriter) {
	SendError(w, http.StatusUnauthorized, "resource.error.unauthorized", "Unauthorized.")
}

// SendNotFound writes a 404 JSON error response with default resource.error.notFound metadata.
func SendNotFound(w http.ResponseWriter, key, fallback string) {
	if key == "" {
		key = "resource.error.notFound"
	}
	if fallback == "" {
		fallback = "Not found."
	}
	SendError(w, http.StatusNotFound, key, fallback)
}

// SendForbidden writes a 403 JSON error response with default resource.error.forbidden metadata.
func SendForbidden(w http.ResponseWriter, key, fallback string) {
	if key == "" {
		key = "resource.error.forbidden"
	}
	if fallback == "" {
		fallback = "Forbidden."
	}
	SendError(w, http.StatusForbidden, key, fallback)
}

// SendValidationError formats validation issues as a 400 JSON error response.
func SendValidationError(w http.ResponseWriter, key string, issues []validation.Issue) {
	parts := make([]string, len(issues))
	for i, issue := range issues {
		parts[i] = issue.Field + ": " + issue.Message
	}
	httpmiddleware.WriteJSON(w, http.StatusBadRequest, httpmiddleware.ErrorBody{
		Error:    strings.Join(parts, ", "),
		ErrorKey: key,
	})
}

// SendServerError logs an internal failure and writes a sanitized 500 JSON error response.
func SendServerError(w http.ResponseWriter, r *http.Request, log logger.Logger, key, message string, err error, fields ...logger.Field) {
	if log != nil {
		ctx := context.Background()
		if r != nil {
			ctx = r.Context()
		}
		logFields := append([]logger.Field(nil), fields...)
		if err != nil {
			logFields = append(logFields, logger.Field{Key: "error", Value: err.Error()})
		}
		log.Log(ctx, logger.Error, message, logFields...)
	}
	SendError(w, http.StatusInternalServerError, key, message)
}
