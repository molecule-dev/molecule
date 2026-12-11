package resource

import (
	"net/http"
	"strings"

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

// AuthenticateRoute protects a resource handler using the app's authenticated
// user extractor. A missing extractor or user returns the public 401 response.
func AuthenticateRoute(userID func(*http.Request) string) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if userID == nil || userID(r) == "" {
				httpmiddleware.WriteError(w, http.StatusUnauthorized, "resource.error.unauthorized", "Unauthorized.")
				return
			}
			next.ServeHTTP(w, r)
		})
	}
}
