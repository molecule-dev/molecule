// Package semanticsearch composes text embeddings and a vector store for retrieval.
package semanticsearch

import (
	"context"
	"errors"
	"math"
	"slices"
	"strings"

	"github.com/molecule-dev/molecule/go/core/embeddings"
	"github.com/molecule-dev/molecule/go/core/vectorstore"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

var (
	ErrInput     = errors.New("semantic search: invalid corpus request")
	ErrProvider  = errors.New("semantic search: embeddings or vector store provider is not configured")
	ErrEmbedding = errors.New("semantic search: embeddings did not match the input")
)

type Document struct {
	ID       string         `json:"id"`
	Text     string         `json:"text"`
	Metadata map[string]any `json:"metadata,omitempty"`
}

type IndexInput struct {
	Collection string     `json:"collection"`
	Documents  []Document `json:"documents"`
	Model      string     `json:"model,omitempty"`
}

type IndexResult struct {
	Indexed   int `json:"indexed"`
	Dimension int `json:"dimension"`
}

type Query struct {
	Collection string               `json:"collection"`
	Query      string               `json:"query"`
	TopK       int                  `json:"topK,omitempty"`
	Filters    []vectorstore.Filter `json:"filter,omitempty"`
	MinScore   *float64             `json:"minScore,omitempty"`
	Model      string               `json:"model,omitempty"`
}

type Hit struct {
	ID       string         `json:"id"`
	Score    float64        `json:"score"`
	Metadata map[string]any `json:"metadata,omitempty"`
	Content  *string        `json:"content,omitempty"`
}

type RemoveInput struct {
	Collection string   `json:"collection"`
	IDs        []string `json:"ids"`
}

// Service resolves application bonds when explicit providers are omitted.
type Service struct {
	Registry   *bond.Registry
	Embeddings embeddings.Provider
	Vectors    vectorstore.Provider
}

func (s Service) embeddingProvider() (embeddings.Provider, error) {
	if s.Embeddings != nil {
		return s.Embeddings, nil
	}
	if s.Registry != nil {
		if provider, ok := bond.Get[embeddings.Provider](s.Registry, embeddings.Category); ok {
			return provider, nil
		}
	}
	return nil, ErrProvider
}

func (s Service) vectorProvider() (vectorstore.Provider, error) {
	if s.Vectors != nil {
		return s.Vectors, nil
	}
	if s.Registry != nil {
		if provider, ok := bond.Get[vectorstore.Provider](s.Registry, vectorstore.Category); ok {
			return provider, nil
		}
	}
	return nil, ErrProvider
}

func (s Service) IndexDocuments(ctx context.Context, input IndexInput) (IndexResult, error) {
	if len(input.Documents) == 0 {
		return IndexResult{}, nil
	}
	if strings.TrimSpace(input.Collection) == "" || len(input.Documents) > 1000 {
		return IndexResult{}, ErrInput
	}
	seen := make(map[string]bool, len(input.Documents))
	texts := make([]string, len(input.Documents))
	for i, document := range input.Documents {
		if strings.TrimSpace(document.ID) == "" || strings.TrimSpace(document.Text) == "" || seen[document.ID] {
			return IndexResult{}, ErrInput
		}
		seen[document.ID] = true
		texts[i] = document.Text
	}
	embedder, err := s.embeddingProvider()
	if err != nil {
		return IndexResult{}, err
	}
	store, err := s.vectorProvider()
	if err != nil {
		return IndexResult{}, err
	}
	computed, err := embedder.Embed(ctx, texts, embeddings.Options{Model: input.Model, InputType: embeddings.DocumentInput})
	if err != nil {
		return IndexResult{}, err
	}
	if len(computed.Vectors) != len(texts) {
		return IndexResult{}, ErrEmbedding
	}
	dimension := len(computed.Vectors[0])
	records := make([]vectorstore.Record, len(texts))
	for i, document := range input.Documents {
		if err := vectorstore.Validate(computed.Vectors[i], dimension); err != nil {
			return IndexResult{}, errors.Join(ErrEmbedding, err)
		}
		text := document.Text
		records[i] = vectorstore.Record{ID: document.ID, Embedding: computed.Vectors[i], Content: &text, Metadata: document.Metadata}
	}
	collections, err := store.Collections(ctx)
	if err != nil {
		return IndexResult{}, err
	}
	if !slices.Contains(collections, input.Collection) {
		if err := store.Create(ctx, vectorstore.Collection{Name: input.Collection, Metric: vectorstore.Cosine, Dimension: dimension}); err != nil {
			return IndexResult{}, err
		}
	}
	if err := store.Upsert(ctx, input.Collection, records); err != nil {
		return IndexResult{}, err
	}
	return IndexResult{Indexed: len(records), Dimension: dimension}, nil
}

func (s Service) Search(ctx context.Context, input Query) ([]Hit, error) {
	if strings.TrimSpace(input.Collection) == "" || strings.TrimSpace(input.Query) == "" || input.TopK < 0 || input.TopK > 1000 ||
		input.MinScore != nil && (math.IsNaN(*input.MinScore) || math.IsInf(*input.MinScore, 0)) {
		return nil, ErrInput
	}
	embedder, err := s.embeddingProvider()
	if err != nil {
		return nil, err
	}
	store, err := s.vectorProvider()
	if err != nil {
		return nil, err
	}
	computed, err := embedder.Embed(ctx, []string{input.Query}, embeddings.Options{Model: input.Model, InputType: embeddings.QueryInput})
	if err != nil {
		return nil, err
	}
	if len(computed.Vectors) != 1 || vectorstore.Validate(computed.Vectors[0], len(computed.Vectors[0])) != nil {
		return nil, ErrEmbedding
	}
	hits, err := store.Query(ctx, vectorstore.Query{Collection: input.Collection, Embedding: computed.Vectors[0],
		TopK: input.TopK, MinScore: input.MinScore, Filters: input.Filters})
	if err != nil {
		return nil, err
	}
	result := make([]Hit, len(hits))
	for i, hit := range hits {
		result[i] = Hit{ID: hit.Record.ID, Score: hit.Score, Metadata: hit.Record.Metadata, Content: hit.Record.Content}
	}
	return result, nil
}

func (s Service) RemoveDocuments(ctx context.Context, input RemoveInput) error {
	if len(input.IDs) == 0 {
		return nil
	}
	if strings.TrimSpace(input.Collection) == "" {
		return ErrInput
	}
	store, err := s.vectorProvider()
	if err != nil {
		return err
	}
	return store.Delete(ctx, input.Collection, input.IDs)
}
