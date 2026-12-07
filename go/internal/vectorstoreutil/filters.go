// Package vectorstoreutil validates shared provider inputs.
package vectorstoreutil

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"

	"github.com/molecule-dev/molecule/go/core/vectorstore"
)

// PrepareFilters validates filters once and normalizes values to JSON scalars.
func PrepareFilters(filters []vectorstore.Filter) ([]vectorstore.Filter, error) {
	prepared := make([]vectorstore.Filter, 0, len(filters))
	for _, filter := range filters {
		if filter.Field == "" {
			return nil, vectorstore.ErrInvalidFilter
		}
		raw, err := json.Marshal(filter.Value)
		if err != nil || json.Unmarshal(raw, &filter.Value) != nil {
			return nil, vectorstore.ErrInvalidFilter
		}
		switch filter.Operator {
		case "eq", "ne":
			if !scalar(filter.Value) {
				return nil, vectorstore.ErrInvalidFilter
			}
		case "gt", "gte", "lt", "lte":
			if _, ok := filter.Value.(float64); !ok {
				return nil, vectorstore.ErrInvalidFilter
			}
		case "in":
			values, ok := filter.Value.([]any)
			if !ok {
				return nil, vectorstore.ErrInvalidFilter
			}
			for _, value := range values {
				if !scalar(value) {
					return nil, vectorstore.ErrInvalidFilter
				}
			}
		default:
			return nil, fmt.Errorf("%w: unsupported operator %q", vectorstore.ErrInvalidFilter, filter.Operator)
		}
		prepared = append(prepared, filter)
	}
	return prepared, nil
}

func scalar(value any) bool {
	switch value.(type) {
	case bool, float64, string:
		return true
	default:
		return false
	}
}

// Matches checks prepared filters against JSON-decoded metadata.
func Matches(metadata map[string]any, filters []vectorstore.Filter) bool {
	for _, filter := range filters {
		value, ok := metadata[filter.Field]
		if !ok || !match(value, filter) {
			return false
		}
	}
	return true
}

func match(value any, filter vectorstore.Filter) bool {
	switch filter.Operator {
	case "eq":
		return value == filter.Value
	case "ne":
		return value != filter.Value
	case "in":
		for _, candidate := range filter.Value.([]any) {
			if candidate == value {
				return true
			}
		}
		return false
	}
	left, ok := value.(float64)
	if !ok {
		return false
	}
	right := filter.Value.(float64)
	switch filter.Operator {
	case "gt":
		return left > right
	case "gte":
		return left >= right
	case "lt":
		return left < right
	case "lte":
		return left <= right
	}
	return false
}

// ResolveMetric applies the default and rejects unknown metric names.
func ResolveMetric(metric vectorstore.Metric) (vectorstore.Metric, error) {
	switch metric {
	case "", vectorstore.Cosine:
		return vectorstore.Cosine, nil
	case vectorstore.Euclidean, vectorstore.InnerProduct:
		return metric, nil
	default:
		return "", fmt.Errorf("vector store: unsupported metric %q", metric)
	}
}

// QueryLimit bounds the number of records a single request can return.
func QueryLimit(topK int) int {
	if topK < 1 {
		return 10
	}
	return min(topK, 10_000)
}

// ValidateThreshold prevents silent widening for nonfinite score thresholds.
func ValidateThreshold(score *float64) error {
	if score != nil && (math.IsNaN(*score) || math.IsInf(*score, 0)) {
		return errors.New("vector store: score threshold must be finite")
	}
	return nil
}
