package httpmiddleware

import (
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"golang.org/x/text/encoding/unicode"
)

type HonoJSONBodyOptions struct {
	// Limit accepts a byte count or a size such as 100kb or 1.5mb.
	Limit  string
	Strict *bool
	Types  []string
}

var bodyLimitPattern = regexp.MustCompile(`(?i)^([\d.]+)\s*(b|kb|mb|gb)?$`)

// NewHonoJSONBodyParser preserves the default Hono bond's route-specific limits.
func NewHonoJSONBodyParser(options HonoJSONBodyOptions) (func(http.Handler) http.Handler, error) {
	return honoBodyParser(options, false)
}

// HonoBodyParser parses JSON and URL-encoded input and leaves upload bodies readable.
func HonoBodyParser(next http.Handler) http.Handler {
	parser, _ := honoBodyParser(HonoJSONBodyOptions{}, true)
	return parser(next)
}

func honoBodyParser(options HonoJSONBodyOptions, parseForms bool) (func(http.Handler) http.Handler, error) {
	limit := int64(100 << 10)
	if parseForms {
		limit = 2 << 20
	}
	if options.Limit != "" {
		parts := bodyLimitPattern.FindStringSubmatch(options.Limit)
		if parts == nil {
			return nil, errors.New("invalid request body limit")
		}
		factors := map[string]float64{"": 1, "b": 1, "kb": 1 << 10, "mb": 1 << 20, "gb": 1 << 30}
		value, err := strconv.ParseFloat(parts[1], 64)
		value = math.Floor(value * factors[strings.ToLower(parts[2])])
		if err != nil || value < 1 || value > 1<<53-1 {
			return nil, errors.New("invalid request body limit")
		}
		limit = int64(value)
	}
	types := slices.Clone(options.Types)
	if types == nil {
		types = []string{"application/json"}
	}
	strict := options.Strict == nil || *options.Strict
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if _, exists := r.Context().Value(bodyContextKey{}).(Body); exists {
				next.ServeHTTP(w, r)
				return
			}
			media, _, _ := strings.Cut(r.Header.Get("Content-Type"), ";")
			media = strings.ToLower(strings.TrimSpace(media))
			form := parseForms && media == "application/x-www-form-urlencoded"
			if !form && !matchesMediaType(types, media) {
				next.ServeHTTP(w, withBody(r, Body{Value: map[string]any{}}))
				return
			}
			if r.ContentLength > limit {
				honoBodyError(w, r, form, &http.MaxBytesError{Limit: limit})
				return
			}
			raw, err := readRequest(w, r, limit)
			if err != nil {
				honoBodyError(w, r, form, err)
				return
			}
			text, err := unicode.UTF8BOM.NewDecoder().Bytes(raw)
			if err != nil {
				honoBodyError(w, r, form, err)
				return
			}
			var body Body
			if form {
				body.Value, err = parseHonoForm(string(text), limit)
			} else {
				body.Value, err = decodeJSONBody(text, strict)
				if parseForms && len(text) > 0 {
					body.Raw = text
				}
			}
			if err != nil {
				honoBodyError(w, r, form, err)
				return
			}
			next.ServeHTTP(w, withBody(r, body))
		})
	}, nil
}

func matchesMediaType(types []string, actual string) bool {
	actualTop, actualSub, split := strings.Cut(actual, "/")
	for _, offered := range types {
		offered = strings.ToLower(offered)
		if actual == offered {
			return true
		}
		top, sub, hasType := strings.Cut(offered, "/")
		if split && hasType && actualTop != "" && actualSub != "" && (top == "*" || top == actualTop) &&
			(sub == actualSub || sub == "*" || strings.HasPrefix(sub, "*+") && strings.HasSuffix(actualSub, sub[1:])) {
			return true
		}
	}
	return false
}

func honoBodyError(w http.ResponseWriter, r *http.Request, form bool, err error) {
	if form {
		bodyError(w, r, err)
		return
	}
	writeMiddlewareInternalError(w, r)
}

func writeMiddlewareInternalError(w http.ResponseWriter, r *http.Request) {
	if r.Context().Err() == nil {
		w.Header().Del("Set-Cookie")
		w.Header().Del("Content-Length")
		WriteJSON(w, http.StatusInternalServerError, map[string]string{"error": "Internal Server Error"})
	}
}

func parseHonoForm(raw string, limit int64) (map[string]any, error) {
	values := make(map[string]any)
	count := 0
	for field := range strings.SplitSeq(raw, "&") {
		if field == "" {
			continue
		}
		name, data, _ := strings.Cut(field, "=")
		data = decodeFormField(data)
		count++
		if count > 100 || len(data) > 1<<20 {
			return nil, &http.MaxBytesError{Limit: limit}
		}
		var value any
		if err := json.Unmarshal([]byte(data), &value); err != nil {
			value = data
		}
		values[decodeFormField(name)] = value
	}
	return values, nil
}

func decodeFormField(value string) string {
	if !strings.ContainsAny(value, "+%") {
		return value
	}
	var decoded strings.Builder
	decoded.Grow(len(value))
	for i := 0; i < len(value); i++ {
		current := value[i]
		if current == '+' {
			current = ' '
		} else if current == '%' && i+2 < len(value) {
			if code, err := strconv.ParseUint(value[i+1:i+3], 16, 8); err == nil {
				current = byte(code)
				i += 2
			}
		}
		decoded.WriteByte(current)
	}
	value, _ = unicode.UTF8.NewDecoder().String(decoded.String())
	return value
}
