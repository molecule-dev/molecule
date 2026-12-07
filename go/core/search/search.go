// Package search defines full-text indexing, queries, and suggestions.
package search

import "context"

// Category is the search provider bond category.
const Category = "search"

// FieldType is a normalized search index field type.
type FieldType string

const (
	Text    FieldType = "text"
	Keyword FieldType = "keyword"
	Number  FieldType = "number"
	Boolean FieldType = "boolean"
	Date    FieldType = "date"
	Geo     FieldType = "geo"
)

// Schema describes indexed fields and their supported roles.
type Schema struct {
	Fields     map[string]FieldType
	Searchable []string
	Filterable []string
	Sortable   []string
}

// Document supplies a stable ID alongside fields.
type Document struct {
	ID     string
	Fields map[string]any
}

// BulkResult records the per-document outcome.
type BulkResult struct {
	Indexed int               `json:"indexed"`
	Failed  int               `json:"failed"`
	Errors  map[string]string `json:"errors"`
}

// Sort selects a field and its direction.
type Sort struct {
	Field      string
	Descending bool
}

// Query is a full-text or browse request with filters and optional facets.
type Query struct {
	Text          string
	Filters       map[string]any
	Facets        []string
	Sort          []Sort
	Page, PerPage int
	Highlight     bool
	Fields        []string
}

// Hit is a single ranked matching document.
type Hit struct {
	ID         string              `json:"id"`
	Score      float64             `json:"score"`
	Document   map[string]any      `json:"document"`
	Highlights map[string][]string `json:"highlights,omitempty"`
}

// Facet represents one value and its matching count.
type Facet struct {
	Value string `json:"value"`
	Count int64  `json:"count"`
}

// Result holds a page of search results and optional facet counts.
type Result struct {
	Hits             []Hit              `json:"hits"`
	Total            int64              `json:"total"`
	Page             int                `json:"page"`
	PerPage          int                `json:"perPage"`
	Facets           map[string][]Facet `json:"facets,omitempty"`
	ProcessingTimeMs int64              `json:"processingTimeMs"`
}

// SuggestOptions controls typeahead output.
type SuggestOptions struct {
	Limit  int
	Fields []string
	Fuzzy  bool
}

// Suggestion is a suggested text match.
type Suggestion struct {
	Text        string  `json:"text"`
	Score       float64 `json:"score"`
	Highlighted string  `json:"highlighted,omitempty"`
}

// Provider defines the search contract independent of a backend.
type Provider interface {
	CreateIndex(context.Context, string, Schema) error
	DeleteIndex(context.Context, string) error
	Index(context.Context, string, Document) error
	BulkIndex(context.Context, string, []Document) (BulkResult, error)
	Search(context.Context, string, Query) (Result, error)
	Delete(context.Context, string, string) error
	Suggest(context.Context, string, string, SuggestOptions) ([]Suggestion, error)
	Get(context.Context, string, string) (map[string]any, error)
}
