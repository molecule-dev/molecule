package pgvector

import (
	"context"
	"encoding/json"
	"math"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/molecule-dev/molecule/go/core/vectorstore"
	"github.com/molecule-dev/molecule/go/internal/vectorstoreutil"
)

func (p *Provider) Query(ctx context.Context, query vectorstore.Query) ([]vectorstore.Result, error) {
	filters, err := vectorstoreutil.PrepareFilters(query.Filters)
	if err != nil {
		return nil, err
	}
	if err = vectorstoreutil.ValidateThreshold(query.MinScore); err != nil {
		return nil, err
	}
	results := make([]vectorstore.Result, 0)
	err = p.withCollection(ctx, query.Collection, false, func(tx pgx.Tx, collection vectorstore.Collection) error {
		if collection.Name == "" {
			return vectorstore.ErrMissingCollection
		}
		embedding, err := encode(query.Embedding, collection.Dimension)
		if err != nil {
			return err
		}
		operator, _ := operators(collection.Metric)
		distance := "embedding " + operator + " $1::text::vector"
		conditions, args, err := predicates([]any{embedding, vectorstoreutil.QueryLimit(query.TopK)}, filters)
		if err != nil {
			return err
		}
		rows, err := tx.Query(ctx, "SELECT id, embedding::text, metadata, content, "+distance+
			" FROM "+p.table(collection.Name)+conditions+" ORDER BY "+distance+" LIMIT $2", args...)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var value float64
			record, err := readRecord(rows, &value)
			if err != nil {
				return err
			}
			score := distanceScore(value, collection.Metric)
			if !math.IsNaN(score) && !math.IsInf(score, 0) && (query.MinScore == nil || score >= *query.MinScore) {
				results = append(results, vectorstore.Result{Record: record, Score: score})
			}
		}
		return rows.Err()
	})
	return results, err
}

func predicates(args []any, filters []vectorstore.Filter) (string, []any, error) {
	if len(filters) == 0 {
		return "", args, nil
	}
	conditions := make([]string, 0, len(filters))
	bind := func(value any) string {
		args = append(args, value)
		return "$" + strconv.Itoa(len(args))
	}
	comparisons := map[string]string{"gt": ">", "gte": ">=", "lt": "<", "lte": "<="}
	for _, filter := range filters {
		field := "(metadata -> " + bind(filter.Field) + "::text)"
		value, err := json.Marshal(filter.Value)
		if err != nil {
			return "", nil, err
		}
		switch filter.Operator {
		case "eq":
			conditions = append(conditions, field+" = "+bind(value)+"::jsonb")
		case "ne":
			conditions = append(conditions, field+" <> "+bind(value)+"::jsonb")
		case "in":
			conditions = append(conditions, bind(value)+"::jsonb @> jsonb_build_array("+field+")")
		default:
			// Only JSON numbers participate. The CASE prevents double parsing
			// from raising an error on heterogeneous metadata values.
			conditions = append(conditions, "(CASE WHEN jsonb_typeof("+field+") = 'number' THEN "+field+"::numeric END) "+
				comparisons[filter.Operator]+" "+bind(string(value))+"::text::numeric")
		}
	}
	return " WHERE " + strings.Join(conditions, " AND "), args, nil
}

func distanceScore(distance float64, metric vectorstore.Metric) float64 {
	switch metric {
	case vectorstore.InnerProduct:
		return -distance
	case vectorstore.Euclidean:
		return 1 / (1 + distance)
	default:
		return 1 - distance
	}
}
