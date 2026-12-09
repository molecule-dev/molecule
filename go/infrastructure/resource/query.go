package resource

import (
	"context"
	"net/http"
	"net/url"
	"strconv"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
)

// Query lists resources using the base API's indexed timestamp pagination.
// Supported options are limit, orderBy, orderDirection, and before/after
// createdAt or updatedAt filters written using bracketed query keys.
func (c *CRUD) Query(ctx context.Context, query url.Values) Response {
	options, valid := parseQuery(query)
	if !valid {
		return c.failure(http.StatusBadRequest, "badRequest", "Bad request.")
	}
	rows, err := c.store.FindMany(ctx, c.config.Table, options)
	if err != nil {
		return c.failure(http.StatusBadRequest, "badRequest", "Bad request.")
	}
	props := make([]database.Record, 0, len(rows))
	for _, row := range rows {
		props = append(props, formatProps(row))
	}
	return Response{StatusCode: http.StatusOK, Body: props}
}

func parseQuery(query url.Values) (database.FindOptions, bool) {
	for _, name := range []string{"limit", "orderBy", "orderDirection"} {
		if values, set := query[name]; set && (len(values) != 1 || values[0] == "") {
			return database.FindOptions{}, false
		}
	}
	limit := 100
	if value := query.Get("limit"); value != "" {
		var err error
		limit, err = strconv.Atoi(value)
		if err != nil || limit < 1 || limit > 10_000 {
			return database.FindOptions{}, false
		}
	}
	order := query.Get("orderBy")
	if order == "" {
		order = "updatedAt"
	}
	if order != "createdAt" && order != "updatedAt" {
		return database.FindOptions{}, false
	}
	direction := query.Get("orderDirection")
	if direction != "" && direction != "asc" && direction != "desc" {
		return database.FindOptions{}, false
	}
	options := database.FindOptions{Limit: &limit, Order: []database.Order{{Field: order, Descending: direction != "asc", Chronological: true}}}
	for _, filter := range []struct {
		name     string
		operator database.Operator
	}{{"before", database.Less}, {"after", database.Greater}} {
		if query.Has(filter.name) {
			return database.FindOptions{}, false
		}
		for _, field := range []string{"createdAt", "updatedAt"} {
			if values, set := query[filter.name+"["+field+"]"]; set {
				if len(values) != 1 {
					return database.FindOptions{}, false
				}
				if values[0] == "" {
					continue
				}
				date, err := time.Parse(time.RFC3339Nano, values[0])
				if err != nil {
					return database.FindOptions{}, false
				}
				options.Where = append(options.Where, database.Condition{Field: field, Operator: filter.operator, Value: date, Chronological: true})
			}
		}
	}
	return options, true
}
