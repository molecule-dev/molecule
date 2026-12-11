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
		args := []any{embedding, ClampTopK(query.TopK)}
		var conditions string
		if p.typeScriptLayout {
			conditions, args = typeScriptPredicates(args, filters)
		} else {
			conditions, args, err = predicates(args, filters)
		}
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

// ClampTopK bounds the number of records requested from PostgreSQL.
func ClampTopK(topK int) int { return vectorstoreutil.QueryLimit(topK) }

var comparisons = map[string]string{"gt": ">", "gte": ">=", "lt": "<", "lte": "<="}

func predicates(args []any, filters []vectorstore.Filter) (string, []any, error) {
	if len(filters) == 0 {
		return "", args, nil
	}
	conditions := make([]string, 0, len(filters))
	bind := func(value any) string {
		args = append(args, value)
		return "$" + strconv.Itoa(len(args))
	}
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

func typeScriptPredicates(args []any, filters []vectorstore.Filter) (string, []any) {
	if len(filters) == 0 {
		return "", args
	}
	conditions := make([]string, 0, len(filters))
	bind := func(value any) string {
		args = append(args, value)
		return "$" + strconv.Itoa(len(args))
	}
	for _, filter := range filters {
		field := "(metadata ->> " + bind(typeScriptName(filter.Field)) + "::text)"
		switch filter.Operator {
		case "eq":
			conditions = append(conditions, field+" = "+bind(typeScriptFilterText(filter.Value)))
		case "ne":
			conditions = append(conditions, field+" <> "+bind(typeScriptFilterText(filter.Value)))
		case "in":
			candidates := filter.Value.([]any)
			values := make([]string, 0, len(candidates))
			for _, candidate := range candidates {
				values = append(values, typeScriptFilterText(candidate))
			}
			conditions = append(conditions, field+" = ANY("+bind(values)+"::text[])")
		default:
			// Shared tables compare numeric strings as well as JSON numbers.
			// Guard the cast so unrelated metadata cannot break a search.
			numeric := "btrim(" + field + ")"
			const pattern = `'^[+-]?([0-9]+([.][0-9]*)?|[.][0-9]+)([eE][+-]?[0-9]{1,3})?$'`
			conditions = append(conditions, "(CASE WHEN length("+numeric+") <= 1024 AND "+numeric+" ~ "+pattern+" THEN "+numeric+"::numeric END) "+
				comparisons[filter.Operator]+" "+bind(typeScriptFilterText(filter.Value))+"::text::numeric")
		}
	}
	return " WHERE " + strings.Join(conditions, " AND "), args
}

func typeScriptFilterText(value any) string {
	if word, ok := value.(string); ok {
		return word
	}
	if number, ok := value.(float64); ok && number == 0 {
		return "0"
	}
	text, _ := json.Marshal(value) // Filters have already been validated as finite JSON scalars.
	return string(text)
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
