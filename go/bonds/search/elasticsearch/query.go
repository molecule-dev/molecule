package elasticsearch

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/search/internal/searchwire"
	"github.com/molecule-dev/molecule/go/core/search"
)

type rawHit struct {
	ID         string              `json:"_id"`
	Score      float64             `json:"_score"`
	Source     json.RawMessage     `json:"_source"`
	Highlights map[string][]string `json:"highlight"`
}

type searchReply struct {
	Hits *struct {
		Total json.RawMessage
		Hits  []rawHit
	}
	Aggregations map[string]struct {
		Buckets []struct {
			Key   json.RawMessage
			Count int64 `json:"doc_count"`
		}
	}
}

func (p *Provider) Search(ctx context.Context, name string, input search.Query) (search.Result, error) {
	index, err := scopedName(p.prefix, name)
	if err != nil {
		return search.Result{}, err
	}
	page, perPage, offset, err := searchwire.Page(input)
	if err != nil || searchwire.Fields(input.Facets) != nil || searchwire.Fields(input.Fields) != nil {
		return search.Result{}, ErrInput
	}
	start := time.Now()
	browse := strings.TrimSpace(input.Text) == ""
	var match map[string]any
	if browse {
		match = map[string]any{"match_all": map[string]any{}}
	} else {
		match = map[string]any{"multi_match": map[string]any{"query": input.Text, "type": "best_fields"}}
	}
	boolean := map[string]any{"must": []map[string]any{match}}
	if len(input.Filters) > 0 {
		var filters []map[string]any
		var fields []string
		for name := range input.Filters {
			fields = append(fields, name)
		}
		slices.Sort(fields)
		if searchwire.Fields(fields) != nil {
			return search.Result{}, ErrInput
		}
		for _, field := range fields {
			value := input.Filters[field]
			scalar, err := searchwire.Scalar(value)
			if err != nil {
				return search.Result{}, ErrInput
			}
			filters = append(filters, map[string]any{"term": map[string]any{field: map[string]json.RawMessage{"value": json.RawMessage(scalar)}}})
		}
		boolean["filter"] = filters
	}
	body := map[string]any{"query": map[string]any{"bool": boolean}, "from": offset, "size": perPage, "track_total_hits": true}
	if len(input.Sort) > 0 {
		if _, err := searchwire.Sort(input.Sort); err != nil {
			return search.Result{}, ErrInput
		}
		sort := make([]map[string]map[string]string, 0, len(input.Sort))
		for _, s := range input.Sort {
			order := "asc"
			if s.Descending {
				order = "desc"
			}
			sort = append(sort, map[string]map[string]string{s.Field: {"order": order}})
		}
		body["sort"] = sort
	}
	if input.Highlight && !browse {
		body["highlight"] = map[string]any{"fields": map[string]any{"*": map[string]any{}},
			"pre_tags": []string{"<em>"}, "post_tags": []string{"</em>"}, "encoder": "html"}
	}
	if len(input.Fields) > 0 {
		body["_source"] = input.Fields
	}
	if len(input.Facets) > 0 {
		aggregations := make(map[string]any, len(input.Facets))
		for _, field := range input.Facets {
			aggregations[field] = map[string]any{"terms": map[string]any{"field": field, "size": 100}}
		}
		body["aggs"] = aggregations
	}
	var reply searchReply
	if _, err := p.request(ctx, http.MethodPost, "/"+index+"/_search", nil, body, &reply, false); err != nil {
		return search.Result{}, err
	}
	if reply.Hits == nil {
		return search.Result{}, ErrWire
	}
	total, err := readTotal(reply.Hits.Total)
	if err != nil {
		return search.Result{}, err
	}
	result := search.Result{
		Hits: make([]search.Hit, 0, len(reply.Hits.Hits)), Total: total, Page: page, PerPage: perPage,
		ProcessingTimeMs: time.Since(start).Milliseconds(),
	}
	for _, hit := range reply.Hits.Hits {
		document := map[string]any{}
		if len(hit.Source) > 0 && json.Unmarshal(hit.Source, &document) != nil {
			return search.Result{}, ErrWire
		}
		if document == nil {
			document = map[string]any{}
		}
		result.Hits = append(result.Hits, search.Hit{ID: hit.ID, Score: hit.Score, Document: document, Highlights: hit.Highlights})
	}
	for _, field := range input.Facets {
		if facet, ok := reply.Aggregations[field]; ok && facet.Buckets != nil {
			if result.Facets == nil {
				result.Facets = map[string][]search.Facet{}
			}
			counts := make([]search.Facet, 0, len(facet.Buckets))
			for _, bucket := range facet.Buckets {
				var value string
				if json.Unmarshal(bucket.Key, &value) != nil {
					value = string(bucket.Key)
				}
				counts = append(counts, search.Facet{Value: value, Count: bucket.Count})
			}
			result.Facets[field] = counts
		}
	}
	return result, nil
}

func readTotal(raw json.RawMessage) (int64, error) {
	if len(raw) == 0 {
		return 0, nil
	}
	var count int64
	if json.Unmarshal(raw, &count) == nil && count >= 0 {
		return count, nil
	}
	var result struct{ Value *int64 }
	if json.Unmarshal(raw, &result) != nil || result.Value == nil || *result.Value < 0 {
		return 0, ErrWire
	}
	return *result.Value, nil
}

func (p *Provider) Suggest(ctx context.Context, name, text string, options search.SuggestOptions) ([]search.Suggestion, error) {
	index, err := scopedName(p.prefix, name)
	if err != nil {
		return nil, err
	}
	limit := options.Limit
	if limit == 0 {
		limit = 10
	}
	if limit < 1 || limit > 250 || searchwire.Fields(options.Fields) != nil {
		return nil, ErrInput
	}
	match := map[string]any{"query": text}
	if options.Fuzzy {
		match["fuzziness"] = "AUTO"
	} else {
		match["type"] = "phrase_prefix"
	}
	if len(options.Fields) > 0 {
		match["fields"] = options.Fields
	}
	body := map[string]any{"query": map[string]any{"multi_match": match}, "size": limit}
	var reply searchReply
	if _, err := p.request(ctx, http.MethodPost, "/"+index+"/_search", nil, body, &reply, false); err != nil {
		return nil, err
	}
	if reply.Hits == nil {
		return nil, ErrWire
	}
	suggestions := make([]search.Suggestion, 0, len(reply.Hits.Hits))
	for _, hit := range reply.Hits.Hits {
		text, err := firstText(hit.Source)
		if err != nil {
			return nil, err
		}
		suggestions = append(suggestions, search.Suggestion{Text: text, Score: hit.Score})
	}
	return suggestions, nil
}

func firstText(data json.RawMessage) (string, error) {
	if len(data) == 0 || bytes.Equal(data, []byte("null")) {
		return "", nil
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	if opening, err := decoder.Token(); err != nil || opening != json.Delim('{') {
		return "", ErrWire
	}
	for decoder.More() {
		if _, err := decoder.Token(); err != nil {
			return "", ErrWire
		}
		var value any
		if decoder.Decode(&value) != nil {
			return "", ErrWire
		}
		if value, ok := value.(string); ok {
			return value, nil
		}
	}
	return "", nil
}
