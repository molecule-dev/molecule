// Package httpmiddleware implements shared net/http middleware and request helpers.
package httpmiddleware

import (
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"net/url"
	"strings"
)

// ErrorBody is the Molecule JSON error envelope.
type ErrorBody struct {
	Error    string `json:"error"`
	ErrorKey string `json:"errorKey"`
}

// MaxJSONBodyBytes limits JSON request parsing, including resource adapters.
const MaxJSONBodyBytes = 1 << 20

// WriteJSON writes a JSON response with the given HTTP status.
func WriteJSON(w http.ResponseWriter, status int, value any) {
	body, err := json.Marshal(value)
	if err != nil {
		status = http.StatusInternalServerError
		body = []byte(`{"error":"Internal server error.","errorKey":"server.error.internal"}`)
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	// The response may already be committed or the client may have disconnected.
	_, _ = w.Write(body)
}

// WriteError writes a public status, translation key and fallback message.
func WriteError(w http.ResponseWriter, status int, key, message string) {
	WriteJSON(w, status, ErrorBody{Error: ErrorMessage(w, key, message), ErrorKey: key})
}

// ErrorMessage resolves the active request's translation or returns the fallback.
func ErrorMessage(w http.ResponseWriter, key, fallback string, params ...map[string]any) string {
	var values map[string]any
	if len(params) != 0 {
		values = params[0]
	}
	for writer := w; writer != nil; {
		if translator, ok := writer.(interface {
			translate(string, string, map[string]any) string
		}); ok {
			return translator.translate(key, fallback, values)
		}
		wrapper, ok := writer.(interface{ Unwrap() http.ResponseWriter })
		if !ok {
			break
		}
		writer = wrapper.Unwrap()
	}
	return fallback
}

// ParseJSON reads exactly one JSON object with a bounded body.
func ParseJSON(r *http.Request, w http.ResponseWriter, target any) bool {
	return parseJSON(r, w, target, '{')
}

// ParseJSONArray reads exactly one JSON array with the normal body limit.
func ParseJSONArray(r *http.Request, w http.ResponseWriter, target any) bool {
	return parseJSON(r, w, target, '[')
}

// ParseJSONValue reads one bounded JSON value for a handler with its own shape validation.
func ParseJSONValue(r *http.Request, w http.ResponseWriter, target any) bool {
	return parseJSON(r, w, target, 0)
}

// JSONFailure describes a JSON boundary error before the response is written.
type JSONFailure struct {
	StatusCode int
	ErrorBody
}

// DecodeJSONValue reads the same bounded value as ParseJSONValue and leaves the
// response uncommitted so a resource can adapt its error envelope.
func DecodeJSONValue(r *http.Request, w http.ResponseWriter, target any) *JSONFailure {
	return decodeJSON(r, w, target, 0)
}

func parseJSON(r *http.Request, w http.ResponseWriter, target any, opening byte) bool {
	if failure := decodeJSON(r, w, target, opening); failure != nil {
		WriteError(w, failure.StatusCode, failure.ErrorKey, failure.Error)
		return false
	}
	return true
}

func decodeJSON(r *http.Request, w http.ResponseWriter, target any, opening byte) *JSONFailure {
	mediaType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if r.Header.Get("Content-Type") != "" && (err != nil || mediaType != "application/json" && !strings.HasSuffix(mediaType, "+json")) {
		return &JSONFailure{http.StatusUnsupportedMediaType, ErrorBody{ErrorKey: "middleware.bodyParser.unsupportedMediaType", Error: "Expected a JSON body."}}
	}
	body := r.Body
	if body == nil {
		body = http.NoBody
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, body, MaxJSONBodyBytes))
	var object json.RawMessage
	if err = decoder.Decode(&object); err == nil {
		if opening != 0 && (len(object) == 0 || object[0] != opening) {
			err = errors.New("unexpected JSON container")
		} else if err = decoder.Decode(new(any)); errors.Is(err, io.EOF) {
			err = json.Unmarshal(object, target)
		} else if err == nil {
			err = errors.New("unexpected additional JSON value")
		}
	}
	if err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			return &JSONFailure{http.StatusRequestEntityTooLarge, ErrorBody{ErrorKey: "middleware.bodyParser.payloadTooLarge", Error: "Request body is too large."}}
		}
		return &JSONFailure{http.StatusBadRequest, ErrorBody{ErrorKey: "middleware.bodyParser.invalidJson", Error: "Invalid JSON request body."}}
	}
	return nil
}

// Cookie resolves a cookie name exactly once. Duplicate names are ambiguous.
func Cookie(r *http.Request, name string) (string, bool) {
	cookies := r.CookiesNamed(name)
	if len(cookies) != 1 || cookies[0].Value == "" {
		return "", false
	}
	return cookies[0].Value, true
}

// OriginPolicy permits same-origin traffic and an explicit set of other origins.
// A wildcard is rejected because this policy supports credentialed requests.
type OriginPolicy struct {
	extra map[string]struct{}
}

// NewOriginPolicy validates each allowed HTTP or HTTPS origin.
func NewOriginPolicy(origins []string) (OriginPolicy, error) {
	policy := OriginPolicy{extra: make(map[string]struct{}, len(origins))}
	for _, raw := range origins {
		origin := strings.TrimSpace(raw)
		if u, err := url.Parse(origin); err != nil || !isOrigin(u) || origin != u.Scheme+"://"+u.Host {
			return OriginPolicy{}, errors.New("cors: each allowed origin must be an HTTP(S) scheme and host")
		}
		policy.extra[origin] = struct{}{}
	}
	return policy, nil
}

func isOrigin(u *url.URL) bool {
	return u != nil && (u.Scheme == "http" || u.Scheme == "https") &&
		u.Hostname() != "" && u.User == nil && u.Path == "" && u.RawQuery == "" && u.Fragment == ""
}

// Allows verifies an origin before emitting credentialed CORS or accepting a cookie write.
func (p OriginPolicy) Allows(r *http.Request, raw string) bool {
	u, err := url.Parse(raw)
	if err != nil || !isOrigin(u) || raw != u.Scheme+"://"+u.Host {
		return false
	}
	if _, ok := p.extra[raw]; ok {
		return true
	}
	scheme := "http"
	if r.TLS != nil {
		scheme = "https"
	}
	return u.Scheme == scheme && strings.EqualFold(u.Host, r.Host)
}

// Wrap serves credentialed preflight and CORS headers for permitted origins.
func (p OriginPolicy) Wrap(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		w.Header().Add("Vary", "Origin")
		preflight := r.Method == http.MethodOptions && r.Header.Get("Access-Control-Request-Method") != ""
		if origin != "" && p.Allows(r, origin) {
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Access-Control-Allow-Credentials", "true")
			w.Header().Set("Access-Control-Expose-Headers", "Authorization")
			if preflight {
				w.Header().Set("Access-Control-Allow-Methods", "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS")
				w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type")
				w.WriteHeader(http.StatusNoContent)
				return
			}
		} else if preflight {
			WriteError(w, http.StatusForbidden, "middleware.cors.originNotAllowed", "Origin is not allowed.")
			return
		}
		next.ServeHTTP(w, r)
	})
}
