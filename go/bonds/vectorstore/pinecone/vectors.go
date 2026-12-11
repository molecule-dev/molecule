package pinecone

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"math"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/vectorstore"
)

const contentKey = "_content"
const upsertBatchSize = 100
const maxUpsertBody = 2_000_000

var errInvalidRecord = errors.New("pinecone: invalid vector record")

type vector struct {
	ID       string         `json:"id"`
	Values   []float64      `json:"values"`
	Metadata map[string]any `json:"metadata,omitempty"`
	Score    float64        `json:"score,omitempty"`
}

func (v vector) record() vectorstore.Record {
	metadata := v.Metadata
	var content *string
	if text, ok := metadata[contentKey].(string); ok {
		content = &text
	}
	delete(metadata, contentKey)
	if len(metadata) == 0 {
		metadata = nil
	}
	if v.Values == nil {
		v.Values = []float64{}
	}
	return vectorstore.Record{ID: v.ID, Embedding: v.Values, Metadata: metadata, Content: content}
}

func validID(id string) bool { return len(id) > 0 && len(id) <= 512 && utf8.ValidString(id) }

func validMetadata(value any) bool {
	switch scalar := value.(type) {
	case string, bool, int, int8, int16, int32, int64, uint, uint8, uint16, uint32, uint64, []string:
		return true
	case float32:
		return finite(float64(scalar))
	case float64:
		return finite(scalar)
	case json.Number:
		number, err := scalar.Float64()
		return err == nil && finite(number)
	default:
		return false
	}
}

func finite(value float64) bool { return !math.IsNaN(value) && !math.IsInf(value, 0) }

func (p *Provider) Upsert(ctx context.Context, collection string, records []vectorstore.Record) error {
	if len(records) == 0 {
		return nil
	}
	index, client, err := p.dataIndex(ctx, collection)
	if err != nil {
		return err
	}
	encoded := make([]json.RawMessage, len(records))
	for indexOfRecord, record := range records {
		if !validID(record.ID) {
			return errInvalidRecord
		}
		if err := vectorstore.Validate(record.Embedding, index.Dimension); err != nil {
			return err
		}
		for field, value := range record.Metadata {
			// The published provider also accepts the legacy _content metadata field.
			// An explicit Content value takes precedence over that field on the wire.
			if field == contentKey {
				if _, ok := value.(string); !ok && record.Content == nil {
					return errInvalidRecord
				}
				continue
			}
			if field == "" || strings.HasPrefix(field, "$") || !validMetadata(value) {
				return errInvalidRecord
			}
		}
		metadata := maps.Clone(record.Metadata)
		if record.Content != nil {
			if metadata == nil {
				metadata = make(map[string]any)
			}
			metadata[contentKey] = *record.Content
		}
		raw, err := json.Marshal(vector{ID: record.ID, Values: record.Embedding, Metadata: metadata})
		if err != nil || len(raw) >= maxUpsertBody-32 {
			return errInvalidRecord
		}
		encoded[indexOfRecord] = raw
	}
	for start := 0; start < len(encoded); {
		end, size := start, len(`{"vectors":[]}`)
		for end < len(encoded) && end-start < upsertBatchSize && size+len(encoded[end])+1 <= maxUpsertBody {
			size += len(encoded[end]) + 1
			end++
		}
		body := struct {
			Vectors []json.RawMessage `json:"vectors"`
		}{encoded[start:end]}
		if _, err := client.Do(ctx, httpclient.Request{URL: "/vectors/upsert", Method: http.MethodPost, Body: body}); err != nil {
			return err
		}
		start = end
	}
	return nil
}

var filterOperators = map[string]string{
	"eq": "$eq", "ne": "$ne", "gt": "$gt", "gte": "$gte", "lt": "$lt", "lte": "$lte", "in": "$in",
}

func queryFilter(filters []vectorstore.Filter) (map[string]any, error) {
	conditions := make([]map[string]any, 0, len(filters))
	for _, filter := range filters {
		op, ok := filterOperators[filter.Operator]
		if !ok || filter.Field == "" || strings.HasPrefix(filter.Field, "$") {
			return nil, vectorstore.ErrInvalidFilter
		}
		conditions = append(conditions, map[string]any{filter.Field: map[string]any{op: filter.Value}})
	}
	switch len(conditions) {
	case 0:
		return nil, nil
	case 1:
		return conditions[0], nil
	default:
		return map[string]any{"$and": conditions}, nil
	}
}

func (p *Provider) Query(ctx context.Context, input vectorstore.Query) ([]vectorstore.Result, error) {
	if input.TopK == 0 {
		input.TopK = 10
	}
	if input.TopK < 1 || input.TopK > 10000 || input.MinScore != nil && !finite(*input.MinScore) {
		return nil, errors.New("pinecone: invalid query limit or minimum score")
	}
	filter, err := queryFilter(input.Filters)
	if err != nil {
		return nil, err
	}
	index, client, err := p.dataIndex(ctx, input.Collection)
	if err != nil {
		return nil, err
	}
	if err := vectorstore.Validate(input.Embedding, index.Dimension); err != nil {
		return nil, err
	}
	body := struct {
		Vector          []float64      `json:"vector"`
		TopK            int            `json:"topK"`
		IncludeMetadata bool           `json:"includeMetadata"`
		IncludeValues   bool           `json:"includeValues"`
		Filter          map[string]any `json:"filter,omitempty"`
	}{input.Embedding, input.TopK, true, true, filter}
	response, _, err := httpclient.JSON[struct {
		Matches []vector `json:"matches"`
	}](ctx, client, httpclient.Request{URL: "/query", Method: http.MethodPost, Body: body})
	if err != nil {
		return nil, err
	}
	results := make([]vectorstore.Result, 0, len(response.Matches))
	for _, match := range response.Matches {
		score := match.Score
		if index.Metric == "euclidean" {
			if score < 0 {
				return nil, errors.New("pinecone: invalid distance in query response")
			}
			score = 1 / (1 + score)
		}
		if input.MinScore == nil || score >= *input.MinScore {
			results = append(results, vectorstore.Result{Record: match.record(), Score: score})
		}
	}
	return results, nil
}

func validateIDs(ids []string) error {
	for _, id := range ids {
		if !validID(id) {
			return errInvalidRecord
		}
	}
	return nil
}

func (p *Provider) Fetch(ctx context.Context, collection string, ids []string) ([]vectorstore.Record, error) {
	result := make([]vectorstore.Record, 0, len(ids))
	if len(ids) == 0 {
		return result, nil
	}
	if err := validateIDs(ids); err != nil {
		return nil, err
	}
	_, client, err := p.dataIndex(ctx, collection)
	if err != nil {
		return nil, err
	}
	seen := make(map[string]bool, len(ids))
	for batch := range slices.Chunk(ids, 10) {
		response, _, err := httpclient.JSON[struct {
			Vectors map[string]vector `json:"vectors"`
		}](ctx, client, httpclient.Request{URL: "/vectors/fetch", Query: url.Values{"ids": batch}})
		if err != nil {
			return nil, err
		}
		for _, id := range batch {
			item, ok := response.Vectors[id]
			if ok && item.ID == id && !seen[id] {
				result = append(result, item.record())
				seen[id] = true
			}
		}
	}
	return result, nil
}

func (p *Provider) Delete(ctx context.Context, collection string, ids []string) error {
	if len(ids) == 0 {
		return nil
	}
	if err := validateIDs(ids); err != nil {
		return err
	}
	_, client, err := p.dataIndex(ctx, collection)
	if err != nil {
		return err
	}
	for batch := range slices.Chunk(ids, 1000) {
		if _, err := client.Do(ctx, httpclient.Request{URL: "/vectors/delete", Method: http.MethodPost, Body: map[string][]string{"ids": batch}}); err != nil {
			return err
		}
	}
	return nil
}
