package resource

import (
	"context"
	"math"
	"net/http"
	"net/url"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

// Query lists resources using the base API's indexed timestamp pagination.
// Supported options are limit, orderBy, orderDirection, and before/after
// createdAt or updatedAt filters written using bracketed query keys.
func (c *CRUD) Query(ctx context.Context, query url.Values) Response {
	options, issues, valid := parseQuery(query, c.store)
	if len(issues) != 0 {
		return Response{StatusCode: http.StatusBadRequest, Body: httpmiddleware.ErrorBody{
			Error: (&validation.IssuesError{Issues: issues}).Error(), ErrorKey: "resource.error.badRequest",
		}}
	}
	if !valid {
		return c.failure(http.StatusBadRequest, "badRequest", "Bad request.")
	}
	rows, err := c.store.FindMany(ctx, c.config.Table, options)
	if err != nil {
		c.logError(ctx, "resource query failed", err)
		return c.failure(http.StatusBadRequest, "badRequest", "Bad request.")
	}
	props := make([]database.Record, 0, len(rows))
	for _, row := range rows {
		props = append(props, formatProps(row))
	}
	return Response{StatusCode: http.StatusOK, Body: props}
}

func parseQuery(query url.Values, store database.DataStore) (database.FindOptions, []validation.Issue, bool) {
	var issues []validation.Issue
	invalid := func(field, message string) {
		issues = append(issues, validation.Issue{Field: "Query." + field, Message: message})
	}
	valid := true
	limit := 100
	if values, set := query["limit"]; set {
		number := math.NaN()
		if len(values) == 1 {
			number = validation.QueryNumber(values[0])
		}
		switch {
		case math.IsNaN(number):
			invalid("limit", "Invalid input: expected number, received NaN")
		case math.IsInf(number, 1):
			invalid("limit", "Invalid input: expected number, received Infinity")
		case math.IsInf(number, -1):
			invalid("limit", "Invalid input: expected number, received -Infinity")
		case number < 1:
			invalid("limit", "Too small: expected number to be >=1")
		case number > 10_000:
			invalid("limit", "Too big: expected number to be <=10000")
		case math.Trunc(number) != number:
			valid = false
			if rounding, ok := store.(interface{ RoundFractionalLimit(float64) (int, bool) }); ok {
				limit, valid = rounding.RoundFractionalLimit(number)
			}
		default:
			limit = int(number)
		}
	}
	order := "updatedAt"
	if values, set := query["orderBy"]; set {
		if len(values) != 1 || values[0] != "createdAt" && values[0] != "updatedAt" {
			invalid("orderBy", `Invalid option: expected one of "createdAt"|"updatedAt"`)
		} else {
			order = values[0]
		}
	}
	direction := "desc"
	if values, set := query["orderDirection"]; set {
		if len(values) != 1 || values[0] != "asc" && values[0] != "desc" {
			invalid("orderDirection", `Invalid option: expected one of "asc"|"desc"`)
		} else {
			direction = values[0]
		}
	}
	options := database.FindOptions{Limit: &limit, Order: []database.Order{{Field: order, Descending: direction != "asc", Chronological: true}}}
	for _, filter := range []struct {
		name     string
		operator database.Operator
	}{{"before", database.Less}, {"after", database.Greater}} {
		if values, set := query[filter.name]; set {
			kind := "string"
			if len(values) != 1 {
				kind = "array"
			}
			invalid(filter.name, "Invalid input: expected object, received "+kind)
			continue
		}
		for _, field := range []string{"createdAt", "updatedAt"} {
			if values, set := query[filter.name+"["+field+"]"]; set {
				if len(values) != 1 {
					invalid(filter.name+"."+field, "Invalid input: expected string, received array")
					continue
				}
				if values[0] == "" {
					continue
				}
				date, err := time.Parse(time.RFC3339Nano, values[0])
				if err != nil {
					valid = false
					continue
				}
				options.Where = append(options.Where, database.Condition{Field: field, Operator: filter.operator, Value: date, Chronological: true})
			}
		}
	}
	return options, issues, valid
}
