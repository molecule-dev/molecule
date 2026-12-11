package postgres

import (
	"context"
	"errors"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/molecule-dev/molecule/go/bonds/search/internal/searchwire"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/search"
)

var lexemeQuote = strings.NewReplacer(`\`, `\\`, `'`, `''`)
var htmlQuote = strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;")

func prefixQuery(text string) string {
	lexemes := strings.Fields(text)
	for i, lexeme := range lexemes {
		lexemes[i] = "'" + lexemeQuote.Replace(lexeme) + "':*"
	}
	return strings.Join(lexemes, " & ")
}

type parameters []any

func (p *parameters) add(value any) string {
	*p = append(*p, value)
	return "$" + strconv.Itoa(len(*p))
}

func (p *Provider) searchSQL(table string, query search.Query) (string, string, string, parameters, error) {
	var params parameters
	from := " FROM " + table
	predicates := make([]string, 0, len(query.Filters)+1)
	var tsQuery, config string
	if prefix := prefixQuery(query.Text); prefix != "" {
		config = params.add(p.language) + "::text::regconfig"
		tsQuery = "to_tsquery(" + config + ", " + params.add(prefix) + ")"
		predicates = append(predicates, "search_vector @@ "+tsQuery)
	}
	for field, raw := range query.Filters {
		value, ok := raw.(string)
		if !ok {
			var err error
			value, err = searchwire.Scalar(raw)
			if err != nil {
				return "", "", "", nil, err
			}
		}
		predicates = append(predicates, "document->>"+params.add(field)+"::text = "+params.add(value))
	}
	if len(predicates) > 0 {
		from += " WHERE " + strings.Join(predicates, " AND ")
	}
	return from, tsQuery, config, params, nil
}

var sortCasts = map[search.FieldType]string{search.Number: "::double precision", search.Date: "::timestamptz", search.Boolean: "::boolean"}

func (p *Provider) Search(ctx context.Context, index string, query search.Query) (search.Result, error) {
	start := time.Now()
	if len(query.Text) > 16384 || len(query.Filters) > 250 || len(query.Sort) > 30 || len(query.Facets) > 50 {
		return search.Result{}, errors.New("search: query exceeds the PostgreSQL search limits")
	}
	table, err := p.table(index)
	if err != nil {
		return search.Result{}, err
	}
	page, size, offset, err := searchwire.Page(query)
	if err != nil {
		return search.Result{}, err
	}
	from, tsQuery, config, filterArgs, err := p.searchSQL(table, query)
	if err != nil {
		return search.Result{}, err
	}
	result := search.Result{Page: page, PerPage: size}
	err = p.pool.WithinTransaction(ctx, func(ctx context.Context, tx database.Transaction) error {
		if _, err := tx.Exec(ctx, `SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`); err != nil {
			return err
		}
		types, _, err := p.fields(ctx, tx, table, index)
		if err != nil {
			return err
		}
		args := append(parameters(nil), filterArgs...)
		order := make([]string, 0, len(query.Sort)+1)
		for _, sort := range query.Sort {
			direction := " ASC"
			if sort.Descending {
				direction = " DESC"
			}
			order = append(order, "(document->>"+args.add(sort.Field)+"::text)"+sortCasts[types[sort.Field]]+direction)
		}
		score := "0::double precision"
		if tsQuery != "" {
			score = "ts_rank(search_vector, " + tsQuery + ")::double precision"
			if len(order) == 0 {
				order = append(order, "score DESC")
			}
		}
		order = append(order, "id ASC")
		headline, marker := "", ""
		if tsQuery != "" && query.Highlight {
			id, err := uuid.NewRandom()
			if err != nil {
				return err
			}
			marker = "go" + strings.ReplaceAll(id.String(), "-", "")
			options := args.add("StartSel=" + marker + "start, StopSel=" + marker + "end")
			headline = ", ts_headline(" + config + ", content, " + tsQuery + ", " + options + ")"
		}
		sql := "SELECT id, CAST(document AS TEXT), " + score + " AS score" + headline + from +
			" ORDER BY " + strings.Join(order, ", ") + " LIMIT " + args.add(size) + " OFFSET " + args.add(offset)
		result.Hits, err = selectHits(ctx, tx, sql, args, marker, query.Fields)
		if err != nil {
			return err
		}
		counts, err := tx.Query(ctx, "SELECT COUNT(*)"+from, filterArgs...)
		if err != nil {
			return err
		}
		if len(counts.Values) != 1 || len(counts.Values[0]) != 1 {
			return errors.New("search: invalid PostgreSQL result count")
		}
		total, ok := counts.Values[0][0].(int64)
		if !ok {
			return errors.New("search: invalid PostgreSQL result count")
		}
		result.Total = total
		if len(query.Facets) != 0 {
			result.Facets, err = selectFacets(ctx, tx, from, filterArgs, query.Facets)
		}
		return err
	})
	if err != nil {
		return search.Result{}, err
	}
	result.ProcessingTimeMs = time.Since(start).Milliseconds()
	return result, nil
}

func selectHits(ctx context.Context, tx database.Transaction, sql string, args parameters, marker string, fields []string) ([]search.Hit, error) {
	rows, err := tx.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	result := make([]search.Hit, 0, len(rows.Values))
	for _, row := range rows.Values {
		document, err := decodeDocument(row[1])
		if err != nil {
			return nil, err
		}
		if fields != nil {
			selected := make(map[string]any, len(fields))
			for _, field := range fields {
				if value, ok := document[field]; ok {
					selected[field] = value
				}
			}
			document = selected
		}
		id, ok := row[0].(string)
		score, ranked := row[2].(float64)
		if !ok || !ranked {
			return nil, errors.New("search: invalid PostgreSQL search hit")
		}
		hit := search.Hit{ID: id, Document: document, Score: score}
		if marker != "" {
			if text, ok := row[3].(string); ok && text != "" {
				snippet := strings.NewReplacer(marker+"start", "<em>", marker+"end", "</em>").Replace(htmlQuote.Replace(text))
				hit.Highlights = map[string][]string{"_content": {snippet}}
			}
		}
		result = append(result, hit)
	}
	return result, nil
}

func selectFacets(ctx context.Context, tx database.Transaction, from string, args parameters, fields []string) (map[string][]search.Facet, error) {
	facets := make(map[string][]search.Facet, len(fields))
	for _, field := range fields {
		if _, seen := facets[field]; seen {
			continue
		}
		params := append(parameters(nil), args...)
		key := params.add(field)
		rows, err := tx.Query(ctx, `SELECT value, COUNT(*) FROM (SELECT document->>`+key+`::text AS value`+from+
			`) AS matching WHERE value IS NOT NULL GROUP BY value ORDER BY COUNT(*) DESC, value ASC LIMIT 100`, params...)
		if err != nil {
			return nil, err
		}
		buckets := make([]search.Facet, 0, len(rows.Values))
		for _, row := range rows.Values {
			value, ok := row[0].(string)
			count, counted := row[1].(int64)
			if !ok || !counted {
				return nil, errors.New("search: invalid PostgreSQL facet result")
			}
			buckets = append(buckets, search.Facet{Value: value, Count: count})
		}
		facets[field] = buckets
	}
	return facets, nil
}

func (p *Provider) Suggest(ctx context.Context, index, prefix string, opts search.SuggestOptions) ([]search.Suggestion, error) {
	if strings.TrimSpace(prefix) == "" {
		return []search.Suggestion{}, nil
	}
	limit := opts.Limit
	if limit == 0 {
		limit = 10
	}
	result, err := p.Search(ctx, index, search.Query{Text: prefix, PerPage: limit})
	if err != nil {
		return nil, err
	}
	return searchwire.Suggestions(result, opts.Fields), nil
}
