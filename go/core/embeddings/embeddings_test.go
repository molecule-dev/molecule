package embeddings_test

import (
	"context"
	"errors"
	"slices"
	"testing"

	"github.com/molecule-dev/molecule/go/core/embeddings"
)

type embedFunc func([]string, embeddings.Options) (embeddings.Result, error)

func (fn embedFunc) Name() string { return "go-embedding-fixture" }

func (fn embedFunc) Embed(_ context.Context, inputs []string, options embeddings.Options) (embeddings.Result, error) {
	return fn(inputs, options)
}

type mediaProvider struct {
	embedFunc
	modes []embeddings.Modality
}

func (p mediaProvider) Modalities() []embeddings.Modality { return p.modes }

func (p mediaProvider) EmbedContent(context.Context, []embeddings.Content, embeddings.Options) (embeddings.Result, error) {
	return embeddings.Result{Vectors: [][]float64{{1}}}, nil
}

func TestEmbeddingConvenienceContract(t *testing.T) {
	provider := embedFunc(func(inputs []string, options embeddings.Options) (embeddings.Result, error) {
		if options.Dimensions != 2 || options.Model != "go-fixture-model" || options.Task != embeddings.Search {
			t.Error("embedding helpers discarded model, dimension or task")
		}
		switch options.InputType {
		case embeddings.QueryInput:
			if !slices.Equal(inputs, []string{"go-query"}) {
				t.Error("query helper changed its input")
			}
			return embeddings.Result{Vectors: [][]float64{{1, 2}}}, nil
		case embeddings.DocumentInput:
			if !slices.Equal(inputs, []string{"go-first", "go-second"}) {
				t.Error("document helper changed input order")
			}
			return embeddings.Result{Vectors: [][]float64{{1, 2}, {3, 4}}}, nil
		default:
			t.Error("embedding helper failed to select an input role")
			return embeddings.Result{}, nil
		}
	})
	options := embeddings.Options{Model: "go-fixture-model", Dimensions: 2, Task: embeddings.Search}
	if vector, err := embeddings.EmbedQuery(t.Context(), provider, "go-query", options); err != nil || !slices.Equal(vector, []float64{1, 2}) {
		t.Fatal("query helper did not unwrap exactly one vector")
	}
	if vectors, err := embeddings.EmbedDocuments(t.Context(), provider, []string{"go-first", "go-second"}, options); err != nil ||
		len(vectors) != 2 || !slices.Equal(vectors[1], []float64{3, 4}) {
		t.Fatal("document helper did not return vectors in order")
	}
	broken := embedFunc(func([]string, embeddings.Options) (embeddings.Result, error) { return embeddings.Result{}, nil })
	if _, err := embeddings.EmbedQuery(t.Context(), broken, "go-invalid-response", options); !errors.Is(err, embeddings.ErrResponse) {
		t.Fatal("query helper accepted a missing vector")
	}
	if _, err := embeddings.EmbedDocuments(t.Context(), nil, nil, options); !errors.Is(err, embeddings.ErrUnbonded) {
		t.Fatal("embeddings helper accepted an unbound provider")
	}
	if !slices.Equal(embeddings.Modalities(provider), []embeddings.Modality{embeddings.Text}) {
		t.Fatal("text-only embeddings did not advertise the default modality")
	}
	multimedia := mediaProvider{embedFunc: provider, modes: []embeddings.Modality{embeddings.Text, embeddings.Image}}
	modes := embeddings.Modalities(multimedia)
	if !slices.Equal(modes, multimedia.modes) {
		t.Fatal("multimodal capabilities changed in the wrapper")
	}
	modes[1] = embeddings.Video
	if multimedia.modes[1] != embeddings.Image {
		t.Fatal("caller could mutate the provider's advertised modalities")
	}
}
