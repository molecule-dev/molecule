package ragqa

import (
	"context"
	"errors"
	"os"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/bonds/ai/opencompat"
	openaiembeddings "github.com/molecule-dev/molecule/go/bonds/embeddings/openai"
	"github.com/molecule-dev/molecule/go/bonds/vectorstore/memory"
	"github.com/molecule-dev/molecule/go/bonds/vectorstore/pgvector"
	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/embeddings"
	"github.com/molecule-dev/molecule/go/core/vectorstore"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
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

func TestRAGQARejectsUngroundedAndExpandedPrompts(t *testing.T) {
	store := new(memory.Provider)
	chat := new(fixtureCompletion)
	p := New(nil, semanticsearch.Service{Embeddings: fixtureEmbedder{}, Vectors: store}, chat)
	if _, err := p.IndexDocument(t.Context(), IndexInput{Collection: "go-limits", DocumentID: "go-source", Text: strings.Repeat("a", 500)}); err != nil {
		t.Fatal(err)
	}
	for _, template := range []string{"{{QUESTION}}", strings.Repeat("{{CONTEXT}}", 4500) + "{{QUESTION}}"} {
		_, err := p.AnswerQuestion(t.Context(), AnswerInput{Collection: "go-limits", Question: "go-question", PromptTemplate: template})
		if !errors.Is(err, ErrPrompt) || chat.calls != 0 {
			t.Fatal("RAG called the model without grounded context or within an unbounded prompt")
		}
	}
}

func TestRAGQAOpenAIAndPgvector(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_AI_COMPOSITION") != "1" || os.Getenv("OPENAI_API_KEY") == "" {
		t.Skip("live RAG verification requires an opted-in OpenAI credential")
	}
	ctx := t.Context()
	databaseURL := dbtest.PostgreSQLURL(t)
	store, err := pgvector.Open(ctx, pgvector.Config{URL: databaseURL, Prefix: "go-rag-"})
	if err != nil {
		t.Fatal("could not open the isolated pgvector provider")
	}
	t.Cleanup(store.Close)
	embedder, err := openaiembeddings.New(openaiembeddings.Config{BaseURL: "https://api.openai.com", Dimensions: 256})
	if err != nil {
		t.Fatal("could not open the OpenAI embedding provider")
	}
	chat, err := opencompat.New(opencompat.Config{Name: "openai", Endpoint: "https://api.openai.com/v1/chat/completions",
		DefaultModel: "gpt-4.1-mini", APIKey: os.Getenv("OPENAI_API_KEY")})
	if err != nil {
		t.Fatal("could not open the OpenAI chat provider")
	}
	registry := new(bond.Registry)
	if err := errors.Join(bond.Register[embeddings.Provider](registry, embeddings.Category, embedder),
		bond.Register[vectorstore.Provider](registry, vectorstore.Category, store), bond.Register[ai.Provider](registry, ai.Category, chat)); err != nil {
		t.Fatal(err)
	}
	p := New(registry, semanticsearch.Service{}, nil)
	const collection = "go-rag-sandbox"
	const document = "go-rag-test-manual"
	for _, sample := range []struct{ id, text, group string }{
		{document, "The blue field station opens at 09:00 UTC on Tuesday. The meeting location is the library.", "go-blue"},
		{"go-rag-neighbor", "The green field station opens at 13:00 UTC on Wednesday.", "go-green"},
	} {
		ids, err := p.IndexDocument(ctx, IndexInput{Collection: collection, DocumentID: sample.id, Text: sample.text, Metadata: map[string]any{"group": sample.group}})
		if err != nil || len(ids) != 1 || ids[0] != sample.id+"::0" {
			t.Fatal("live embeddings did not index the isolated document fixture")
		}
	}
	query := AnswerInput{Collection: collection, Question: "On which day does the blue field station open? Give its day and cite the source.",
		Filters: []vectorstore.Filter{{Field: "group", Operator: "eq", Value: "go-blue"}}}
	result, err := p.AnswerQuestion(ctx, query)
	if err != nil || len(result.Sources) != 1 || result.Sources[0].ID != document+"::0" || result.ContextTokens <= 0 ||
		!strings.Contains(strings.ToLower(result.Answer), "tuesday") || !strings.Contains(result.Answer, "[1]") {
		t.Fatal("live scoped retrieval and chat did not produce a grounded answer with citation")
	}
	if err := p.DeleteDocument(ctx, collection, document, 5); err != nil {
		t.Fatal("could not delete the isolated RAG document")
	}
	result, err = p.AnswerQuestion(ctx, query)
	if err != nil || result.Answer != unknown || len(result.Sources) != 0 {
		t.Fatal("deleted RAG document remained visible to its scoped query")
	}
	hits, err := p.Retrieve(ctx, RetrievalInput{Collection: collection, Query: "When does the green field station open?",
		Filters: []vectorstore.Filter{{Field: "group", Operator: "eq", Value: "go-green"}}})
	if err != nil || len(hits) != 1 || hits[0].ID != "go-rag-neighbor::0" {
		t.Fatal("deleting the isolated RAG document affected a neighboring document")
	}
}
