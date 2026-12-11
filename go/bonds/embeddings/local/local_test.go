package local

import (
	"context"
	"math"
	"os"
	"reflect"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/embeddings"
)

type fakeEngine struct {
	batches []int
	closed  bool
}

func (e *fakeEngine) Infer(_ context.Context, batch []InferenceInput) ([][]float64, error) {
	e.batches = append(e.batches, len(batch))
	vectors := make([][]float64, len(batch))
	for i, item := range batch {
		vectors[i] = []float64{float64(len(*item.Text)), 1}
	}
	return vectors, nil
}

func (e *fakeEngine) Close() error {
	e.closed = true
	return nil
}

func TestLocalTextBatchesAndLifecycle(t *testing.T) {
	engine := &fakeEngine{}
	provider, err := New(Config{Model: "go-model", BatchSize: 2, Engine: engine})
	if err != nil {
		t.Fatal(err)
	}
	empty, err := provider.Embed(t.Context(), nil, embeddings.Options{})
	if err != nil || empty.Vectors == nil || empty.Model != "go-model" || len(engine.batches) != 0 {
		t.Fatalf("empty input should return an empty result without loading: %v", err)
	}
	result, err := provider.Embed(t.Context(), []string{"a", "ab", "abc", "abcd", "abcde"}, embeddings.Options{Dimensions: 184})
	if err != nil || !reflect.DeepEqual(engine.batches, []int{2, 2, 1}) || !reflect.DeepEqual(result.Vectors, [][]float64{{1, 1}, {2, 1}, {3, 1}, {4, 1}, {5, 1}}) || result.Usage != (embeddings.Usage{}) {
		t.Fatalf("unexpected ordered output or reported usage: %v", err)
	}
	if err := provider.Close(); err != nil || !engine.closed {
		t.Fatalf("inference engine was not closed: %v", err)
	}
}

func TestLocalONNXLive(t *testing.T) {
	root := os.Getenv("MOLECULE_TEST_EMBEDDINGS_NODE_DIR")
	if root == "" {
		t.Skip("MOLECULE_TEST_EMBEDDINGS_NODE_DIR is not configured")
	}
	provider, err := New(Config{Model: DefaultModel, NodeDir: root, CacheDir: os.Getenv("MOLECULE_TEST_EMBEDDINGS_CACHE"),
		LocalModelPath: os.Getenv("MOLECULE_TEST_LOCAL_EMBEDDINGS_MODEL_PATH"), RequestTimeout: 3 * time.Minute})
	if err != nil {
		t.Fatal(err)
	}
	defer provider.Close()
	texts := []string{"A striped cat rests on a chair.", "The golden sun appears on the horizon."}
	result, err := provider.Embed(t.Context(), texts, embeddings.Options{})
	if err != nil || len(result.Vectors) != 2 || len(result.Vectors[0]) != 384 || len(result.Vectors[1]) != 384 {
		t.Fatalf("live 384-dimensional ONNX output failed: %v", err)
	}
	var normA, normB, dot float64
	for i, value := range result.Vectors[0] {
		normA += value * value
		normB += result.Vectors[1][i] * result.Vectors[1][i]
		dot += value * result.Vectors[1][i]
	}
	if math.Abs(normA-1) > 1e-5 || math.Abs(normB-1) > 1e-5 || dot >= 0.99 {
		t.Fatal("model output has invalid normalization or cannot distinguish different text")
	}
}
