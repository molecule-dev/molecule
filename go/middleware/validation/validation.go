// Package validation adapts typed validators to net/http routes.
package validation

import (
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	properties "github.com/molecule-dev/molecule/go/utilities/validation"
)

// Input extracts route inputs and produces typed validated values.
type Input[T any] func(*http.Request) (T, []properties.Issue)

// Options customizes a validation failure response.
type Options struct {
	Status int
	Body   func([]properties.Issue) any
}

// Body validates the decoded value supplied by the selected body parser.
func Body[T any](schema properties.Schema[T]) Input[T] {
	return func(r *http.Request) (T, []properties.Issue) {
		return schema(httpmiddleware.ParsedBody(r).Value)
	}
}

// Params validates the route parameters already resolved by Chi.
func Params[T any](schema func(map[string]string) (T, []properties.Issue)) Input[T] {
	return func(r *http.Request) (T, []properties.Issue) {
		values := make(map[string]string)
		if route := chi.RouteContext(r.Context()); route != nil {
			for index, key := range route.URLParams.Keys {
				values[key] = route.URLParams.Values[index]
			}
		}
		return schema(values)
	}
}

func Query[T any](schema func(url.Values) (T, []properties.Issue)) Input[T] {
	return func(r *http.Request) (T, []properties.Issue) { return schema(r.URL.Query()) }
}

type RequestValues[B, P, Q any] struct {
	Body   B
	Params P
	Query  Q
}

// Request validates selected request parts in body, params, query order.
func Request[B, P, Q any](body Input[B], params Input[P], query Input[Q]) Input[RequestValues[B, P, Q]] {
	return func(r *http.Request) (RequestValues[B, P, Q], []properties.Issue) {
		var values RequestValues[B, P, Q]
		var issues []properties.Issue
		if body != nil {
			values.Body, issues = body(r)
		}
		if len(issues) == 0 && params != nil {
			values.Params, issues = params(r)
		}
		if len(issues) == 0 && query != nil {
			values.Query, issues = query(r)
		}
		return values, issues
	}
}

// Handler validates a request before handing typed values to the handler.
func Handler[T any](schema Input[T], options Options, next func(http.ResponseWriter, *http.Request, T)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		value, issues := schema(r)
		if len(issues) == 0 {
			next(w, r, value)
			return
		}
		WriteFailure(w, options, issues)
	}
}

// WriteFailure sends the canonical validation response or the caller's override.
func WriteFailure(w http.ResponseWriter, options Options, issues []properties.Issue) {
	status := options.Status
	if status == 0 {
		status = http.StatusBadRequest
	}
	if options.Body != nil {
		httpmiddleware.WriteJSON(w, status, options.Body(issues))
		return
	}
	httpmiddleware.WriteJSON(w, status, struct {
		Error  string             `json:"error"`
		Errors []properties.Issue `json:"errors"`
	}{httpmiddleware.ErrorMessage(w, "validation.failed", "Validation failed"), issues})
}

// Page is the standard pagination and search input.
type Page struct {
	Page, PerPage       int
	Sort, Order, Search string
}

// ParsePage validates the standard pagination query fields.
func ParsePage(values url.Values) (Page, []properties.Issue) {
	result, issues := ParsePagination(values)
	result.Search, issues = queryString(values, "q", issues)
	return result, issues
}

// ParsePagination validates pagination fields and ignores search parameters.
func ParsePagination(values url.Values) (Page, []properties.Issue) {
	result := Page{Page: 1, PerPage: 20, Order: "desc"}
	var issues []properties.Issue
	for _, field := range []struct {
		Name   string
		Target *int
		Max    int
	}{{"page", &result.Page, 0}, {"perPage", &result.PerPage, 100}} {
		if supplied, ok := values[field.Name]; ok {
			number, code, message := pageNumber(supplied, field.Max)
			if code != "" {
				issues = append(issues, properties.Issue{Field: field.Name, Message: message, Code: code})
				continue
			}
			*field.Target = number
		}
	}
	result.Sort, issues = queryString(values, "sort", issues)
	if values.Has("order") {
		result.Order = values.Get("order")
		if len(values["order"]) != 1 || result.Order != "asc" && result.Order != "desc" {
			issues = append(issues, properties.Issue{Field: "order", Message: `Invalid option: expected one of "asc"|"desc"`, Code: "invalid_value"})
		}
	}
	return result, issues
}

func queryString(values url.Values, key string, issues []properties.Issue) (string, []properties.Issue) {
	if values.Has(key) && len(values[key]) != 1 {
		return "", append(issues, properties.Issue{Field: key, Message: "Invalid input: expected string, received array", Code: "invalid_type"})
	}
	return values.Get(key), issues
}

func pageNumber(values []string, maximum int) (int, string, string) {
	number := math.NaN()
	if len(values) == 1 {
		number = queryNumber(strings.TrimFunc(values[0], numericWhitespace))
	}
	switch {
	case math.IsNaN(number):
		return 0, "invalid_type", "Invalid input: expected number, received NaN"
	case math.IsInf(number, 0):
		sign := ""
		if number < 0 {
			sign = "-"
		}
		return 0, "invalid_type", "Invalid input: expected number, received " + sign + "Infinity"
	case math.Trunc(number) != number:
		return 0, "invalid_type", "Invalid input: expected int, received number"
	case number < -9007199254740991:
		return 0, "too_small", "Too small: expected int to be >=-9007199254740991"
	case number > 9007199254740991:
		return 0, "too_big", "Too big: expected int to be <=9007199254740991"
	case number <= 0:
		return 0, "too_small", "Too small: expected number to be >0"
	case maximum > 0 && number > float64(maximum):
		return 0, "too_big", fmt.Sprintf("Too big: expected number to be <=%d", maximum)
	case number > float64(int(^uint(0)>>1)):
		return 0, "too_big", "Page number exceeds this platform's integer range"
	}
	return int(number), "", ""
}

func numericWhitespace(value rune) bool {
	return value >= '\t' && value <= '\r' || value >= '\u2000' && value <= '\u200a' ||
		strings.ContainsRune(" \u00a0\u1680\u2028\u2029\u202f\u205f\u3000\ufeff", value)
}

var decimalQueryNumber = regexp.MustCompile(`^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$`)

func queryNumber(raw string) float64 {
	switch raw {
	case "":
		return 0
	case "Infinity", "+Infinity":
		return math.Inf(1)
	case "-Infinity":
		return math.Inf(-1)
	}
	if strings.ContainsRune(raw, '_') {
		return math.NaN()
	}
	if len(raw) > 2 && raw[0] == '0' {
		base := 0
		switch raw[1] {
		case 'x', 'X':
			base = 16
		case 'o', 'O':
			base = 8
		case 'b', 'B':
			base = 2
		}
		if base != 0 {
			value, err := strconv.ParseUint(raw[2:], base, 64)
			if err == nil || errors.Is(err, strconv.ErrRange) {
				return float64(value)
			}
			return math.NaN()
		}
	}
	if !decimalQueryNumber.MatchString(raw) {
		return math.NaN()
	}
	value, err := strconv.ParseFloat(raw, 64)
	if err != nil && !math.IsInf(value, 0) {
		return math.NaN()
	}
	return value
}

// ParseIDParams validates the UUID under the standard "id" route parameter.
func ParseIDParams(values map[string]string) (string, []properties.Issue) {
	id, exists := values["id"]
	if !exists {
		return "", []properties.Issue{{Field: "id", Code: "invalid_type", Message: "Invalid input: expected string, received undefined"}}
	}
	if uuid.Valid(id) {
		lower := strings.ToLower(id)
		if lower == "00000000-0000-0000-0000-000000000000" || lower == "ffffffff-ffff-ffff-ffff-ffffffffffff" ||
			lower[14] >= '1' && lower[14] <= '8' && strings.ContainsRune("89ab", rune(lower[19])) {
			return id, nil
		}
	}
	return "", []properties.Issue{{Field: "id", Code: "invalid_format", Message: "Invalid UUID"}}
}

type DataResponse[T any] struct {
	Data T `json:"data"`
}

func Success[T any](data T) DataResponse[T] { return DataResponse[T]{Data: data} }

type FieldError struct {
	Field   string `json:"field"`
	Message string `json:"message"`
}

type ErrorResponse struct {
	Error  string        `json:"error"`
	Errors *[]FieldError `json:"errors,omitempty"`
}

func Error(message string, issues []FieldError) ErrorResponse {
	result := ErrorResponse{Error: message}
	if issues != nil {
		result.Errors = &issues
	}
	return result
}

// Metadata is the standard pagination envelope.
type Metadata struct {
	Page       int   `json:"page"`
	PerPage    int   `json:"perPage"`
	Total      int64 `json:"total"`
	TotalPages int64 `json:"totalPages"`
	HasMore    bool  `json:"hasMore"`
}

// PageResponse wraps a list in the standard pagination envelope.
type PageResponse[T any] struct {
	Data       []T      `json:"data"`
	Pagination Metadata `json:"pagination"`
}

// Paginated creates a response and prevents division by invalid page sizes.
func Paginated[T any](data []T, total int64, page Page) PageResponse[T] {
	page.Page = max(1, page.Page)
	page.PerPage = max(1, page.PerPage)
	total = max(total, 0)
	size := int64(page.PerPage)
	totalPages := total / size
	if total%size != 0 {
		totalPages++
	}
	if data == nil {
		data = []T{}
	}
	return PageResponse[T]{Data: data, Pagination: Metadata{
		Page: page.Page, PerPage: page.PerPage, Total: total,
		TotalPages: totalPages, HasMore: int64(page.Page) < totalPages,
	}}
}
