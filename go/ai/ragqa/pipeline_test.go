package ragqa

import (
	"context"
	"errors"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/bonds/vectorstore/memory"
	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/embeddings"
	"github.com/molecule-dev/molecule/go/core/vectorstore"
	"github.com/molecule-dev/molecule/go/utilities/semanticsearch"
)

type fixtureEmbedder struct{}

func (fixtureEmbedder) Name() string { return "go-fixture" }
func (fixtureEmbedder) Embed(_ context.Context, texts []string, _ embeddings.Options) (embeddings.Result, error) {
	result := embeddings.Result{Vectors: make([][]float64, len(texts))}
	for i := range result.Vectors {
		result.Vectors[i] = []float64{1, 0}
	}
	return result, nil
}

type fixtureCompletion struct {
	last  ai.Chat
	calls int
}

func (*fixtureCompletion) Name() string { return "go-fixture" }
func (f *fixtureCompletion) Chat(_ context.Context, params ai.Chat, emit ai.Emit) error {
	f.last, f.calls = params, f.calls+1
	if err := emit(ai.Event{Type: "text", Content: "Go data "}); err != nil {
		return err
	}
	if err := emit(ai.Event{Type: "text", Content: "[1]"}); err != nil {
		return err
	}
	return emit(ai.Event{Type: "done"})
}

func TestChunkTextBoundariesAndUnicode(t *testing.T) {
	overlap := 2
	chunks, err := ChunkText("Twelve 🌍 characters.\n\nThen another paragraph.", ChunkOptions{MaxChars: 24, Overlap: &overlap})
	if err != nil || len(chunks) < 2 || chunks[0] != "Twelve 🌍 characters." {
		t.Fatalf("paragraph boundary changed: %v %v", chunks, err)
	}
	for _, chunk := range chunks {
		if !utf8.ValidString(chunk) || utf8.RuneCountInString(chunk) > 24 {
			t.Fatalf("chunk split Unicode or exceeded its configured size: %q", chunk)
		}
	}
	if _, err := ChunkText("go-text", ChunkOptions{MaxChars: 2, Overlap: &overlap}); !errors.Is(err, ErrChunking) {
		t.Fatal("nonadvancing overlap was accepted")
	}
	if empty, err := ChunkText("   ", ChunkOptions{}); err != nil || empty == nil || len(empty) != 0 {
		t.Fatal("blank input was submitted for embedding")
	}
}

func TestRAGQARetrievesCitesAndDeletesChunks(t *testing.T) {
	ctx := t.Context()
	store := new(memory.Provider)
	chat := new(fixtureCompletion)
	pipeline := New(nil, semanticsearch.Service{Embeddings: fixtureEmbedder{}, Vectors: store}, chat)
	metadata := map[string]any{"team": "go-blue", "document_id": "go-overwrite", "chunk_index": 9}
	ids, err := pipeline.IndexDocument(ctx, IndexInput{Collection: "go-qa", DocumentID: "go-doc", Text: "A literal {{QUESTION}} variable and a calibration value.", Metadata: metadata})
	if err != nil || len(ids) != 1 || ids[0] != "go-doc::0" || metadata["document_id"] != "go-overwrite" {
		t.Fatal("indexing did not allocate stable document IDs without mutating caller data")
	}
	if _, err := pipeline.IndexDocument(ctx, IndexInput{Collection: "go-qa", DocumentID: "go-other", Text: "Synthetic data from another workspace.", Metadata: map[string]any{"team": "go-green"}}); err != nil {
		t.Fatal(err)
	}
	filter := []vectorstore.Filter{{Field: "team", Operator: "eq", Value: "go-blue"}}
	query := AnswerInput{Collection: "go-qa", Question: "What is recorded?", PromptTemplate: "Excerpts {{CONTEXT}}\nRequest {{QUESTION}}", Model: "go-chat", Filters: filter}
	answer, err := pipeline.AnswerQuestion(ctx, query)
	if err != nil || answer.Answer != "Go data [1]" || len(answer.Sources) != 1 || answer.Sources[0].ID != ids[0] || answer.ContextTokens < 1 ||
		answer.Sources[0].Metadata["document_id"] != "go-doc" || chat.last.Temperature == nil || *chat.last.Temperature != 0.2 || chat.last.Model != "go-chat" ||
		!strings.Contains(*chat.last.Messages[1].Text, "literal {{QUESTION}} variable") || !strings.Contains(*chat.last.Messages[1].Text, "Request What is recorded?") {
		t.Fatalf("grounded answer or numbered source substitutions failed: %v", err)
	}
	if err := pipeline.DeleteDocument(ctx, query.Collection, "go-doc", 5); err != nil {
		t.Fatal(err)
	}
	answer, err = pipeline.AnswerQuestion(ctx, query)
	if err != nil || answer.Answer != unknown || len(answer.Sources) != 0 || chat.calls != 1 {
		t.Fatal("empty retrieval called the model or returned removed sources")
	}
}
