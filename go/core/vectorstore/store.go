// Package vectorstore defines collections, embeddings, and similarity queries.
package vectorstore

import (
	"context"
	"errors"
	"math"
)

// Category is the vector store provider bond category.
const Category = "ai-vector-store"

// Metric identifies the collection's similarity computation.
type Metric string

const (
	Cosine       Metric = "cosine"
	Euclidean    Metric = "euclidean"
	InnerProduct Metric = "inner_product"
)

var (
	ErrInvalidFilter     = errors.New("vector store: invalid metadata filter")
	ErrDimension         = errors.New("vector store: conflicting dimensions")
	ErrInvalidVector     = errors.New("vector store: vector must be finite and nonempty")
	ErrMissingCollection = errors.New("vector store: collection does not exist")
)

// Collection declares a vector space.
type Collection struct {
	Name      string
	Dimension int
	Metric    Metric
}

// Record holds an embedding with optional content and metadata.
type Record struct {
	ID        string         `json:"id"`
	Embedding []float64      `json:"embedding"`
	Metadata  map[string]any `json:"metadata,omitempty"`
	Content   *string        `json:"content,omitempty"`
}

// Filter is a portable metadata predicate.
type Filter struct {
	Field    string
	Operator string
	Value    any
}

// Query configures a search within a collection.
type Query struct {
	Collection string
	Embedding  []float64
	TopK       int
	MinScore   *float64
	Filters    []Filter
}

// Result is an embedding record with a provider-normalized similarity.
type Result struct {
	Record Record  `json:"record"`
	Score  float64 `json:"score"`
}

// Provider stores vectors and performs ranked similarity queries.
type Provider interface {
	Name() string
	Create(context.Context, Collection) error
	DeleteCollection(context.Context, string) error
	Collections(context.Context) ([]string, error)
	Upsert(context.Context, string, []Record) error
	Query(context.Context, Query) ([]Result, error)
	Fetch(context.Context, string, []string) ([]Record, error)
	Delete(context.Context, string, []string) error
}

// Validate checks dimensionality and rejects nonfinite vectors before a write.
func Validate(embedding []float64, dimension int) error {
	if len(embedding) != dimension {
		return ErrDimension
	}
	if dimension == 0 {
		return ErrInvalidVector
	}
	for _, scalar := range embedding {
		if math.IsNaN(scalar) || math.IsInf(scalar, 0) {
			return ErrInvalidVector
		}
	}
	return nil
}
