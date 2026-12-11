package embeddinggemma

import (
	"bytes"
	"context"
	"encoding/json"
	"image"
	"image/png"
	"math"
	"os"
	"reflect"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/embeddings"
)

type recordingEngine struct{ calls [][]InferenceInput }

func (e *recordingEngine) Infer(_ context.Context, batch []InferenceInput) ([][]float64, error) {
	e.calls = append(e.calls, batch)
	vectors := make([][]float64, len(batch))
	for i := range batch {
		vectors[i] = make([]float64, 768)
		vectors[i][0], vectors[i][1] = 0.3, 0.4
		vectors[i][256] = math.Sqrt(0.75)
	}
	return vectors, nil
}

func (*recordingEngine) Close() error { return nil }

func TestGemmaPrefixesAndMatryoshka(t *testing.T) {
	engine := &recordingEngine{}
	provider, err := New(Config{Dimensions: 128, Task: embeddings.Search, BatchSize: 2, Engine: engine})
	if err != nil {
		t.Fatal(err)
	}
	result, err := provider.Embed(t.Context(), []string{"Go query", "title: prewritten | text: A report", "Last"}, embeddings.Options{InputType: embeddings.QueryInput})
	if err != nil || len(engine.calls) != 2 || len(result.Vectors) != 3 || len(result.Vectors[0]) != 128 || result.Usage != (embeddings.Usage{}) {
		t.Fatalf("prefixing or truncated response failed: %v", err)
	}
	if *engine.calls[0][0].Text != "task: search result | query: Go query" || *engine.calls[0][1].Text != "title: prewritten | text: A report" ||
		math.Abs(result.Vectors[0][0]-0.6) > 1e-12 || math.Abs(result.Vectors[0][1]-0.8) > 1e-12 {
		t.Fatal("query prefix, preformatted text or truncation norm differs")
	}
	if _, err := provider.Embed(t.Context(), []string{"document"}, embeddings.Options{Task: embeddings.QuestionAnswering}); err != nil || *engine.calls[2][0].Text != "title: none | text: document" {
		t.Fatalf("document prefix: %v", err)
	}
	if _, err := provider.Embed(t.Context(), []string{"pair"}, embeddings.Options{Task: embeddings.Similarity}); err != nil || *engine.calls[3][0].Text != "task: sentence similarity | query: pair" {
		t.Fatalf("symmetric task prefix: %v", err)
	}
	if _, err := provider.Embed(t.Context(), []string{"invalid"}, embeddings.Options{Dimensions: 300}); err == nil {
		t.Fatal("accepted a dimension the model was never trained for")
	}
	if vector, err := provider.EmbedQuery(t.Context(), "go-index lookup"); err != nil || len(vector) != 128 ||
		*engine.calls[4][0].Text != "task: search result | query: go-index lookup" {
		t.Fatal("query helper did not use the configured task and dimensions")
	}
	if vectors, err := provider.EmbedDocuments(t.Context(), []string{"go-first", "go-second"}); err != nil || len(vectors) != 2 ||
		*engine.calls[5][0].Text != "title: none | text: go-first" || *engine.calls[5][1].Text != "title: none | text: go-second" {
		t.Fatal("document helper did not prefix and preserve document order")
	}
	if vectors, err := provider.EmbedDocuments(t.Context(), nil); err != nil || vectors == nil || len(vectors) != 0 || len(engine.calls) != 6 {
		t.Fatal("the empty document helper invoked inference or returned a nil list")
	}
}

func TestGemmaTypedMediaAndScope(t *testing.T) {
	var fixture bytes.Buffer
	if err := png.Encode(&fixture, image.NewRGBA(image.Rect(0, 0, 2, 2))); err != nil {
		t.Fatal(err)
	}
	engine := &recordingEngine{}
	provider, err := New(Config{Modalities: []embeddings.Modality{embeddings.Image, embeddings.Image, embeddings.Audio}, Engine: engine,
		ResolveMedia: func(_ context.Context, media embeddings.Media) ([]byte, error) {
			if media.URI != "go-uploads/photo.png" {
				t.Fatal("resolver got unexpected reference")
			}
			return fixture.Bytes(), nil
		}})
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(provider.Modalities(), []embeddings.Modality{embeddings.Text, embeddings.Image, embeddings.Audio}) {
		t.Fatal("configured modalities were not deduplicated")
	}
	trusted := embeddings.Media{URI: "go-uploads/photo.png", MIMEType: "image/png"}
	result, err := provider.EmbedContent(t.Context(), []embeddings.Content{{Text: "Describe", Image: &trusted}}, embeddings.Options{})
	if err != nil || len(result.Vectors) != 1 || len(result.Vectors[0]) != 768 || len(engine.calls) != 1 ||
		*engine.calls[0][0].Text != "title: none | text: Describe <|image|>" || !bytes.Equal(engine.calls[0][0].Image, fixture.Bytes()) {
		t.Fatalf("multimodal inference did not receive validated bytes and a marker: %v", err)
	}
	for _, invalid := range []embeddings.Content{{Video: &trusted}, {Audio: &embeddings.Media{MIMEType: "audio/mpeg", Bytes: []byte("unapproved")}},
		{Image: &embeddings.Media{MIMEType: "image/jpeg", Bytes: fixture.Bytes()}}} {
		if _, err := provider.EmbedContent(t.Context(), []embeddings.Content{invalid}, embeddings.Options{}); err == nil {
			t.Fatal("invalid media passed validation")
		}
	}
	noResolver, err := New(Config{Modalities: []embeddings.Modality{embeddings.Image}, Engine: engine})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := noResolver.EmbedContent(t.Context(), []embeddings.Content{{Image: &trusted}}, embeddings.Options{}); err == nil {
		t.Fatal("reference was accepted without an owned resolver")
	}
}

func TestGemmaONNXPythonReferenceLive(t *testing.T) {
	root, fixture := os.Getenv("MOLECULE_TEST_EMBEDDINGS_NODE_DIR"), os.Getenv("MOLECULE_TEST_EMBEDDINGGEMMA_REFERENCE")
	if root == "" || fixture == "" {
		t.Skip("EmbeddingGemma ONNX runtime and Python reference fixture are not configured")
	}
	data, err := os.ReadFile(fixture)
	if err != nil {
		t.Fatal(err)
	}
	var reference struct {
		Texts   []string    `json:"texts"`
		Vectors [][]float64 `json:"vectors"`
	}
	if err := json.Unmarshal(data, &reference); err != nil || len(reference.Texts) == 0 || len(reference.Texts) != len(reference.Vectors) {
		t.Fatalf("invalid Python fixture: %v", err)
	}
	provider, err := New(Config{Model: DefaultModel, Dtype: "q8", NodeDir: root, CacheDir: os.Getenv("MOLECULE_TEST_EMBEDDINGS_CACHE"),
		LocalModelPath: os.Getenv("MOLECULE_TEST_EMBEDDINGGEMMA_MODEL_PATH"), RequestTimeout: 5 * time.Minute})
	if err != nil {
		t.Fatal(err)
	}
	defer provider.Close()
	result, err := provider.Embed(t.Context(), reference.Texts, embeddings.Options{})
	if err != nil || len(result.Vectors) != len(reference.Vectors) {
		t.Fatalf("live EmbeddingGemma output: %v", err)
	}
	for i, vector := range result.Vectors {
		expected := reference.Vectors[i]
		if len(vector) != 768 || len(expected) != len(vector) {
			t.Fatal("wrong ONNX or Python reference dimensions")
		}
		var dot, gotNorm, wantNorm float64
		for j, element := range vector {
			dot += element * expected[j]
			gotNorm += element * element
			wantNorm += expected[j] * expected[j]
		}
		if cosine := dot / math.Sqrt(gotNorm*wantNorm); !(cosine >= 0.999) {
			t.Fatalf("vector %d cosine %.6f falls below the Python parity contract", i, cosine)
		}
	}
}
