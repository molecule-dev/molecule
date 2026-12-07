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

	"github.com/molecule-dev/molecule/go/core/vectorstore"
	"github.com/molecule-dev/molecule/go/internal/vectorstoreutil"
)

type collection struct {
	config  vectorstore.Collection
	records map[string]vectorstore.Record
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
	return slices.Sorted(maps.Keys(p.collections)), nil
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
	for _, record := range collection.records {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if !vectorstoreutil.Matches(record.Metadata, filters) {
			continue
		}
		score := similarity(query.Embedding, record.Embedding, collection.config.Metric)
		if query.MinScore == nil || score >= *query.MinScore {
			results = append(results, vectorstore.Result{Record: record, Score: score})
		}
	}
	slices.SortFunc(results, func(a, b vectorstore.Result) int {
		if order := cmp.Compare(b.Score, a.Score); order != 0 {
			return order
		}
		return cmp.Compare(a.Record.ID, b.Record.ID)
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
	var dot, aSquared, bSquared, distance float64
	for i, left := range a {
		right := b[i]
		dot += left * right
		aSquared += left * left
		bSquared += right * right
		distance = math.Hypot(distance, left-right)
	}
	switch metric {
	case vectorstore.InnerProduct:
		return dot
	case vectorstore.Euclidean:
		return 1 / (1 + distance)
	default:
		if aSquared == 0 || bSquared == 0 {
			return 0.5
		}
		return (dot/(math.Sqrt(aSquared)*math.Sqrt(bSquared)) + 1) / 2
	}
}
