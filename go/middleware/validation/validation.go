// Package validation adapts typed validators to net/http routes.
package validation

import (
	"net/http"
	"net/url"
	"strconv"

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

// Handler validates a request before handing typed values to the handler.
func Handler[T any](schema Input[T], options Options, next func(http.ResponseWriter, *http.Request, T)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		value, issues := schema(r)
		if len(issues) == 0 {
			next(w, r, value)
			return
		}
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
}

// Page is the standard pagination and search input.
type Page struct {
	Page, PerPage       int
	Sort, Order, Search string
}

// ParsePage validates the standard pagination query fields.
func ParsePage(values url.Values) (Page, []properties.Issue) {
	result := Page{Page: 1, PerPage: 20, Order: "desc", Sort: values.Get("sort"), Search: values.Get("q")}
	var issues []properties.Issue
	for _, field := range []struct {
		Name   string
		Target *int
		Max    int
	}{{"page", &result.Page, 0}, {"perPage", &result.PerPage, 100}} {
		if values.Has(field.Name) {
			number, err := strconv.Atoi(values.Get(field.Name))
			if err != nil || number <= 0 || field.Max > 0 && number > field.Max {
				issues = append(issues, properties.Issue{Field: field.Name, Message: "Expected a valid positive integer", Code: "invalid_value"})
			} else {
				*field.Target = number
			}
		}
	}
	if values.Has("order") {
		result.Order = values.Get("order")
		if result.Order != "asc" && result.Order != "desc" {
			issues = append(issues, properties.Issue{Field: "order", Message: "Expected asc or desc", Code: "invalid_value"})
		}
	}
	return result, issues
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
