// Package memory provides an application-local in-memory vector store.
package memory

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"maps"
	"math"
	"slices"
	"sync"
	"unicode/utf16"

	"github.com/molecule-dev/molecule/go/core/vectorstore"
	"github.com/molecule-dev/molecule/go/internal/vectorstoreutil"
)

type collection struct {
	config  vectorstore.Collection
	records map[string]vectorstore.Record
	order   []string
}

// Provider stores independent collections in memory. Its zero value is ready to use.
type Provider struct {
	mu          sync.RWMutex
	collections map[string]*collection
}

var _ vectorstore.Provider = (*Provider)(nil)

func (*Provider) Name() string { return "memory" }

func (p *Provider) Create(ctx context.Context, config vectorstore.Collection) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if config.Name == "" || config.Dimension <= 0 {
		return errors.New("memory vector store: a name and positive dimension are required")
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if existing := p.collections[config.Name]; existing != nil {
		if existing.config.Dimension != config.Dimension {
			return vectorstore.ErrDimension
		}
		return nil
	}
	metric, err := vectorstoreutil.ResolveMetric(config.Metric)
	if err != nil {
		return err
	}
	config.Metric = metric
	if p.collections == nil {
		p.collections = make(map[string]*collection)
	}
	p.collections[config.Name] = &collection{config: config, records: make(map[string]vectorstore.Record)}
	return nil
}

func (p *Provider) DeleteCollection(ctx context.Context, name string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	delete(p.collections, name)
	return nil
}

func (p *Provider) Collections(ctx context.Context) ([]string, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	p.mu.RLock()
	defer p.mu.RUnlock()
	names := make([]string, 0, len(p.collections))
	names = slices.AppendSeq(names, maps.Keys(p.collections))
	slices.SortFunc(names, func(a, b string) int {
		return slices.Compare(utf16.Encode([]rune(a)), utf16.Encode([]rune(b)))
	})
	return names, nil
}

func (p *Provider) Upsert(ctx context.Context, name string, records []vectorstore.Record) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	collection := p.collections[name]
	if collection == nil {
		return vectorstore.ErrMissingCollection
	}
	clones := make([]vectorstore.Record, 0, len(records))
	for _, record := range records {
		if err := vectorstore.Validate(record.Embedding, collection.config.Dimension); err != nil {
			return err
		}
		copy, err := clone(record)
		if err != nil {
			return err
		}
		clones = append(clones, copy)
	}
	for _, record := range clones {
		if _, exists := collection.records[record.ID]; !exists {
			collection.order = append(collection.order, record.ID)
		}
		collection.records[record.ID] = record
	}
	return nil
}

func (p *Provider) Query(ctx context.Context, query vectorstore.Query) ([]vectorstore.Result, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	filters, err := vectorstoreutil.PrepareFilters(query.Filters)
	if err != nil {
		return nil, err
	}
	if err = vectorstoreutil.ValidateThreshold(query.MinScore); err != nil {
		return nil, err
	}
	p.mu.RLock()
	defer p.mu.RUnlock()
	collection := p.collections[query.Collection]
	if collection == nil {
		return nil, vectorstore.ErrMissingCollection
	}
	if err := vectorstore.Validate(query.Embedding, collection.config.Dimension); err != nil {
		return nil, err
	}
	results := make([]vectorstore.Result, 0)
	if query.TopK < 0 {
		return nil, errors.New("memory vector store: topK must be nonnegative")
	}
	if query.TopKSet && query.TopK == 0 {
		return results, nil
	}
	for _, id := range collection.order {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		record := collection.records[id]
		if !vectorstoreutil.Matches(record.Metadata, filters) {
			continue
		}
		score := similarity(query.Embedding, record.Embedding, collection.config.Metric)
		if math.IsNaN(score) || math.IsInf(score, 0) {
			return nil, errors.New("memory vector store: score is outside the finite range")
		}
		if query.MinScore == nil || score >= *query.MinScore {
			results = append(results, vectorstore.Result{Record: record, Score: score})
		}
	}
	slices.SortStableFunc(results, func(a, b vectorstore.Result) int {
		return cmp.Compare(b.Score, a.Score)
	})
	results = results[:min(len(results), vectorstoreutil.QueryLimit(query.TopK))]
	for i := range results {
		results[i].Record, err = clone(results[i].Record)
		if err != nil {
			return nil, err
		}
	}
	return results, nil
}

func (p *Provider) Fetch(ctx context.Context, name string, ids []string) ([]vectorstore.Record, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	p.mu.RLock()
	defer p.mu.RUnlock()
	records := make([]vectorstore.Record, 0)
	collection := p.collections[name]
	if collection == nil {
		return records, nil
	}
	for _, id := range ids {
		if record, ok := collection.records[id]; ok {
			copy, err := clone(record)
			if err != nil {
				return nil, err
			}
			records = append(records, copy)
		}
	}
	return records, nil
}

func (p *Provider) Delete(ctx context.Context, name string, ids []string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if collection := p.collections[name]; collection != nil {
		for _, id := range ids {
			delete(collection.records, id)
		}
		collection.order = slices.DeleteFunc(collection.order, func(id string) bool {
			_, exists := collection.records[id]
			return !exists
		})
	}
	return nil
}

func clone(record vectorstore.Record) (vectorstore.Record, error) {
	copy := vectorstore.Record{ID: record.ID, Embedding: slices.Clone(record.Embedding)}
	if record.Content != nil {
		content := *record.Content
		copy.Content = &content
	}
	if record.Metadata != nil {
		encoded, err := json.Marshal(record.Metadata)
		if err != nil {
			return vectorstore.Record{}, errors.New("memory vector store: metadata must be JSON serializable")
		}
		if err = json.Unmarshal(encoded, &copy.Metadata); err != nil {
			return vectorstore.Record{}, err
		}
	}
	return copy, nil
}

func similarity(a, b []float64, metric vectorstore.Metric) float64 {
	switch metric {
	case vectorstore.InnerProduct:
		var dot float64
		for i, left := range a {
			dot += left * b[i]
		}
		return dot
	case vectorstore.Euclidean:
		var distance float64
		for i, left := range a {
			distance = math.Hypot(distance, left-b[i])
		}
		return 1 / (1 + distance)
	default:
		return cosineScore(a, b)
	}
}

func cosineScore(a, b []float64) float64 {
	var aScale, bScale float64
	for i := range a {
		aScale = max(aScale, math.Abs(a[i]))
		bScale = max(bScale, math.Abs(b[i]))
	}
	if aScale == 0 || bScale == 0 {
		return 0.5
	}
	// Scaling before multiplication avoids overflow and underflow in the norms.
	var dot, aSquared, bSquared float64
	for i := range a {
		left, right := a[i]/aScale, b[i]/bScale
		dot += left * right
		aSquared += left * left
		bSquared += right * right
	}
	cosine := min(1, max(-1, dot/(math.Sqrt(aSquared)*math.Sqrt(bSquared))))
	return (cosine + 1) / 2
}
