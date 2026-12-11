package httpmiddleware

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"net/url"
	"slices"
	"strings"
)

const BodyParserCategory = "middleware:body-parser"
const JSONParserCategory = "middleware:body-parser:json-factory"
const UploadParserCategory = "middleware:body-parser:upload-factory"

type JSONBodyOptions struct {
	MaxBytes int64
	Strict   *bool
	Types    []string
}

type Body struct {
	Value any
	Raw   []byte
}

type bodyContextKey struct{}

func ParsedBody(r *http.Request) Body {
	if value, ok := r.Context().Value(bodyContextKey{}).(Body); ok {
		value.Raw = slices.Clone(value.Raw)
		return value
	}
	return Body{Value: map[string]any{}}
}

func withBody(r *http.Request, body Body) *http.Request {
	return r.WithContext(context.WithValue(r.Context(), bodyContextKey{}, body))
}

func acceptsMedia(types []string, declared string) bool {
	if len(types) == 0 {
		return true
	}
	for _, pattern := range types {
		pattern = strings.ToLower(strings.TrimSpace(pattern))
		if pattern == declared || strings.HasSuffix(pattern, "/*") && strings.HasPrefix(declared, strings.TrimSuffix(pattern, "*")) {
			return true
		}
	}
	return false
}

func decodeJSONBody(raw []byte, strict bool) (any, error) {
	value := any(map[string]any{})
	if len(raw) == 0 {
		return value, nil
	}
	body := bytes.Trim(raw, " \t\r\n")
	if strict && (len(body) == 0 || body[0] != '{' && body[0] != '[') {
		return nil, errors.New("body parser: expected an object or array")
	}
	if err := json.Unmarshal(raw, &value); err != nil {
		return nil, err
	}
	return value, nil
}

type replayBody struct {
	io.Reader
	io.Closer
}

func readRequest(w http.ResponseWriter, r *http.Request, limit int64) ([]byte, error) {
	if r.Body == nil || r.Body == http.NoBody {
		return nil, nil
	}
	reader := http.MaxBytesReader(w, r.Body, limit)
	data, err := io.ReadAll(reader)
	if err == nil {
		// Existing net/http handlers can still read the exact signature input.
		r.Body = replayBody{bytes.NewReader(data), reader}
	} else {
		_ = reader.Close()
	}
	return data, err
}

func bodyError(w http.ResponseWriter, r *http.Request, err error) {
	if r.Context().Err() != nil {
		return
	}
	var large *http.MaxBytesError
	if errors.As(err, &large) {
		WriteError(w, 413, "middleware.error.payloadTooLarge", "The request is too large.")
	} else {
		WriteError(w, 400, "middleware.error.badRequest", "Bad request.")
	}
}

// NewJSONBodyParser creates middleware that leaves unrelated media types untouched.
func NewJSONBodyParser(options JSONBodyOptions) (func(http.Handler) http.Handler, error) {
	limit := options.MaxBytes
	if limit == 0 {
		limit = 2 << 20
	}
	if limit < 1 {
		return nil, errors.New("body parser: byte limit must be positive")
	}
	strict := options.Strict == nil || *options.Strict
	types := slices.Clone(options.Types)
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			media, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
			isJSON := media == "application/json" || strings.HasSuffix(media, "+json")
			if len(types) > 0 {
				isJSON = acceptsMedia(types, media)
			}
			if !isJSON {
				next.ServeHTTP(w, r)
				return
			}
			raw, err := readRequest(w, r, limit)
			if err != nil {
				bodyError(w, r, err)
				return
			}
			value, err := decodeJSONBody(raw, strict)
			if err != nil {
				bodyError(w, r, err)
				return
			}
			next.ServeHTTP(w, withBody(r, Body{Value: value, Raw: raw}))
		})
	}, nil
}

// BodyParser handles JSON and URL-encoded bodies without consuming multipart or other bodies.
func BodyParser(next http.Handler) http.Handler {
	parser, _ := NewJSONBodyParser(JSONBodyOptions{})
	jsonRequest := parser(next)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		media, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if media != "application/x-www-form-urlencoded" {
			jsonRequest.ServeHTTP(w, r)
			return
		}
		raw, err := readRequest(w, r, 2<<20)
		if err != nil {
			bodyError(w, r, err)
			return
		}
		form, err := url.ParseQuery(string(raw))
		if err != nil {
			bodyError(w, r, err)
			return
		}
		values := make(map[string]any, len(form))
		fields := 0
		for key, group := range form {
			for _, item := range group {
				fields++
				if fields > 100 || len(key) > 1<<20 || len(item) > 1<<20 {
					bodyError(w, r, &http.MaxBytesError{Limit: 2 << 20})
					return
				}
				var parsed any
				if err := json.Unmarshal([]byte(item), &parsed); err != nil {
					parsed = item
				}
				values[key] = parsed
			}
		}
		next.ServeHTTP(w, withBody(r, Body{Value: values}))
	})
}
