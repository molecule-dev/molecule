// Package searchwire validates common search operations.
package searchwire

import (
	"encoding/json"
	"errors"
	"maps"
	"math"
	"regexp"
	"slices"
	"strings"

	"github.com/molecule-dev/molecule/go/core/search"
)

var (
	index = regexp.MustCompile(`^[A-Za-z0-9_-]{1,190}$`)
	field = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_.-]*$`)
)

// Name validates an indexed collection name in the provider namespace.
func Name(prefix, name string) (string, error) {
	target := prefix + name
	if name == "" || !index.MatchString(target) {
		return "", errors.New("search: invalid index name")
	}
	return target, nil
}

// Fields validates filters, facets, projections and sorting identifiers.
func Fields(names []string) error {
	for _, name := range names {
		if !field.MatchString(name) {
			return errors.New("search: invalid field identifier")
		}
	}
	return nil
}

// Page supplies bounded pagination defaults and a checked offset.
func Page(input search.Query) (page, perPage, offset int, err error) {
	page, perPage = input.Page, input.PerPage
	if page == 0 {
		page = 1
	}
	if perPage == 0 {
		perPage = 20
	}
	if page < 1 || perPage < 1 || perPage > 250 || page > math.MaxInt/perPage {
		return 0, 0, 0, errors.New("search: invalid pagination")
	}
	return page, perPage, (page - 1) * perPage, nil
}

// Sort validates and formats field direction clauses.
func Sort(fields []search.Sort) ([]string, error) {
	result := make([]string, len(fields))
	for i, item := range fields {
		if !field.MatchString(item.Field) {
			return nil, errors.New("search: invalid sort field")
		}
		direction := "asc"
		if item.Descending {
			direction = "desc"
		}
		result[i] = item.Field + ":" + direction
	}
	return result, nil
}

// DocumentID validates a single, non-relative document identifier.
func DocumentID(id string) error {
	if id == "" || id == "." || id == ".." || strings.ContainsAny(id, "/\\\x00\r\n") {
		return errors.New("search: invalid document ID")
	}
	return nil
}

// Payload attaches the caller's document identity.
func Payload(doc search.Document) (map[string]any, error) {
	if err := DocumentID(doc.ID); err != nil {
		return nil, err
	}
	result := make(map[string]any, len(doc.Fields)+1)
	maps.Copy(result, doc.Fields)
	result["id"] = doc.ID
	return result, nil
}

// Scalar accepts the portable filter value types.
func Scalar(value any) (string, error) {
	switch value.(type) {
	case string, bool, int, int32, int64, uint32, uint64, float32, float64, json.Number:
		text, err := json.Marshal(value)
		if err != nil {
			return "", errors.New("search: invalid filter value")
		}
		return string(text), nil
	default:
		return "", errors.New("search: filter value must be a scalar")
	}
}

// Suggestions extracts normalized textual suggestions from search results.
func Suggestions(result search.Result, fields []string) []search.Suggestion {
	suggestions := make([]search.Suggestion, 0, len(result.Hits))
	for _, hit := range result.Hits {
		names := fields
		if len(names) == 0 {
			names = slices.Sorted(maps.Keys(hit.Document))
		}
		for _, name := range names {
			if name == "id" {
				continue
			}
			text, ok := hit.Document[name].(string)
			if !ok || text == "" {
				continue
			}
			value := search.Suggestion{Text: text, Score: hit.Score}
			if snippets := hit.Highlights[name]; len(snippets) > 0 {
				value.Highlighted = snippets[0]
			}
			suggestions = append(suggestions, value)
			break
		}
	}
	return suggestions
}
