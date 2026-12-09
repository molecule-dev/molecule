package sqlite

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/molecule-dev/molecule/go/bonds/search/internal/searchwire"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/search"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

var words = regexp.MustCompile(`[\p{L}\p{N}\p{Co}][\p{L}\p{N}\p{M}\p{Co}]*`)
var escapeSnippet = strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;")

func matchExpression(text string) string {
	matches := words.FindAllString(text, -1)
	if len(matches) == 0 {
		return `""`
	}
	for i, word := range matches {
		matches[i] = `"` + word + `"*`
	}
	return strings.Join(matches, " ")
}

type bindings []any

func (b *bindings) add(value any) string {
	*b = append(*b, value)
	return "$" + strconv.Itoa(len(*b))
}

func path(field string) string {
	encoded, _ := json.Marshal(field)
	return `$.` + string(encoded)
}

func searchFrom(table tables, query search.Query, b *bindings) (string, bool, error) {
	from := " FROM " + table.docs + " AS d"
	var predicates []string
	matching := strings.TrimFunc(query.Text, validation.JavaScriptWhitespace) != ""
	if matching {
		from += " JOIN " + table.fts + " ON " + table.fts + ".rowid = d.rowid"
		predicates = append(predicates, table.fts+" MATCH "+b.add(matchExpression(query.Text)))
	}
	for field, value := range query.Filters {
		encoded, err := json.Marshal(value)
		if err != nil {
			return "", false, errors.New("search: filter is not a JSON value")
		}
		fieldPath := b.add(path(field))
		if first := encoded[0]; first == '-' || (first >= '0' && first <= '9') {
			predicates = append(predicates, "(json_type(d.document, "+fieldPath+") IN ('integer', 'real') AND json_extract(d.document, "+fieldPath+") = json_extract("+b.add(string(encoded))+", '$'))")
			continue
		}
		predicates = append(predicates, "(d.document -> "+fieldPath+") = "+b.add(string(encoded)))
	}
	if len(predicates) != 0 {
		from += " WHERE " + strings.Join(predicates, " AND ")
	}
	return from, matching, nil
}

func (p *Provider) Search(ctx context.Context, index string, query search.Query) (search.Result, error) {
	started := time.Now()
	if len(query.Text) > 16384 || len(query.Sort) > 30 || len(query.Filters) > 250 || len(query.Facets) > 50 {
		return search.Result{}, errors.New("search: query exceeds the SQLite search limits")
	}
	table, err := names(index)
	if err != nil {
		return search.Result{}, err
	}
	page, size, offset, err := searchwire.Page(query)
	if err != nil {
		return search.Result{}, err
	}
	var filters bindings
	from, matching, err := searchFrom(table, query, &filters)
	if err != nil {
		return search.Result{}, err
	}
	args := append(bindings(nil), filters...)
	score := "0.0"
	if matching {
		score = "-" + table.fts + ".rank"
	}
	var order []string
	for _, sort := range query.Sort {
		direction := " ASC"
		if sort.Descending {
			direction = " DESC"
		}
		order = append(order, "json_extract(d.document, "+args.add(path(sort.Field))+")"+direction)
	}
	if len(order) == 0 && matching {
		order = append(order, "score DESC")
	}
	order = append(order, "d.id ASC")
	marker, snippet := "", ""
	if matching && query.Highlight {
		id, err := uuid.NewRandom()
		if err != nil {
			return search.Result{}, err
		}
		marker = id.String()
		snippet = ", snippet(" + table.fts + ", 0, " + args.add(marker+"[") + ", " + args.add(marker+"]") + ", ' ... ', 24)"
	}
	selectHits := "SELECT d.id, d.document, " + score + " AS score" + snippet + from + " ORDER BY " + strings.Join(order, ", ") +
		" LIMIT " + args.add(size) + " OFFSET " + args.add(offset)
	result := search.Result{Hits: []search.Hit{}, Page: page, PerPage: size}
	err = p.pool.WithinTransaction(ctx, func(ctx context.Context, tx database.Transaction) error {
		var err error
		result.Hits, err = selectDocuments(ctx, tx, selectHits, args, marker, query.Fields)
		if err != nil {
			return err
		}
		result.Total, err = count(ctx, tx, "SELECT count(*)"+from, filters...)
		if err != nil || len(query.Facets) == 0 {
			return err
		}
		result.Facets, err = selectFacets(ctx, tx, query.Facets, from, filters)
		return err
	})
	if err != nil {
		return search.Result{}, err
	}
	result.ProcessingTimeMs = time.Since(started).Milliseconds()
	return result, nil
}

func selectDocuments(ctx context.Context, tx database.Transaction, sql string, args bindings, marker string, fields []string) ([]search.Hit, error) {
	rows, err := tx.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	hits := make([]search.Hit, 0, len(rows.Values))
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
		score, ok := row[2].(float64)
		if !ok {
			return nil, errors.New("search: invalid SQLite FTS score")
		}
		hit := search.Hit{ID: fmt.Sprint(row[0]), Document: document, Score: score}
		if marker != "" && row[3] != nil {
			encoded := escapeSnippet.Replace(fmt.Sprint(row[3]))
			highlight := strings.NewReplacer(marker+"[", "<em>", marker+"]", "</em>").Replace(encoded)
			hit.Highlights = map[string][]string{"_content": {highlight}}
		}
		hits = append(hits, hit)
	}
	return hits, nil
}

func selectFacets(ctx context.Context, tx database.Transaction, fields []string, from string, filters bindings) (map[string][]search.Facet, error) {
	result := make(map[string][]search.Facet, len(fields))
	for _, field := range fields {
		if _, ok := result[field]; ok {
			continue
		}
		params := append(bindings(nil), filters...)
		pathArg := params.add(path(field))
		rows, err := tx.Query(ctx, `SELECT CASE json_type(bucket) WHEN 'text' THEN json_extract(bucket, '$') ELSE bucket END AS value,
			count(*) AS count FROM (SELECT d.document -> `+pathArg+` AS bucket`+from+`)
			WHERE bucket IS NOT NULL AND bucket != 'null' GROUP BY value ORDER BY count DESC, value ASC LIMIT 100`, params...)
		if err != nil {
			return nil, err
		}
		buckets := make([]search.Facet, 0, len(rows.Values))
		for _, row := range rows.Values {
			value, ok := row[1].(int64)
			if !ok {
				return nil, errors.New("search: invalid SQLite facet count")
			}
			buckets = append(buckets, search.Facet{Value: fmt.Sprint(row[0]), Count: value})
		}
		result[field] = buckets
	}
	return result, nil
}

func (p *Provider) Suggest(ctx context.Context, index, prefix string, options search.SuggestOptions) ([]search.Suggestion, error) {
	if strings.TrimFunc(prefix, validation.JavaScriptWhitespace) == "" {
		return []search.Suggestion{}, nil
	}
	limit := options.Limit
	if limit == 0 {
		limit = 10
	}
	if limit < 1 || limit > 250 || len(prefix) > 16384 {
		return nil, errors.New("search: invalid SQLite suggestion limits")
	}
	table, err := names(index)
	if err != nil {
		return nil, err
	}
	var params bindings
	label := `WHERE field.type = 'text' AND field.key <> 'id' ORDER BY field.id`
	if options.Fields != nil {
		encoded, err := json.Marshal(options.Fields)
		if err != nil {
			return nil, err
		}
		label = "JOIN json_each(" + params.add(string(encoded)) + `) AS preferred ON preferred.value = field.key
			WHERE field.type = 'text' ORDER BY preferred.key`
	}
	rows, err := p.pool.Query(ctx, `SELECT (SELECT field.value FROM json_each(d.document) AS field `+label+` LIMIT 1) AS text,
		-`+table.fts+`.rank AS score FROM `+table.fts+` JOIN `+table.docs+` AS d ON d.rowid = `+table.fts+`.rowid
		WHERE `+table.fts+` MATCH `+params.add(matchExpression(prefix))+` AND text IS NOT NULL ORDER BY score DESC, d.id ASC LIMIT `+params.add(limit), params...)
	if err != nil {
		return nil, err
	}
	result := make([]search.Suggestion, 0, len(rows.Values))
	for _, row := range rows.Values {
		text, ok := row[0].(string)
		score, ranked := row[1].(float64)
		if !ok || !ranked {
			return nil, errors.New("search: invalid SQLite suggestion")
		}
		result = append(result, search.Suggestion{Text: text, Score: score})
	}
	return result, nil
}
