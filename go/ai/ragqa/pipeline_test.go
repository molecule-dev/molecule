package ragqa

import (
	"context"
	"errors"
	"os"
	"slices"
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
	if chunks, err := ChunkText("go-text", ChunkOptions{MaxChars: 2, Overlap: &overlap}); err != nil ||
		!slices.Equal(chunks, []string{"go", "o-", "-t", "te", "ex", "xt"}) {
		t.Fatal("equal overlap did not make forward progress")
	}
	if chunks, err := ChunkText("   ", ChunkOptions{}); err != nil || !slices.Equal(chunks, []string{"   "}) {
		t.Fatal("short whitespace changed in the public chunker")
	}
}

func TestChunkTextTypeScriptContract(t *testing.T) {
	for _, fixture := range []struct {
		name, text string
		options    ChunkOptions
		want       []string
	}{
		{"empty", "", ChunkOptions{MaxChars: 10}, []string{""}},
		{"default overlap", "abcdef", ChunkOptions{MaxChars: 4}, []string{"abcd", "bcde", "cdef"}},
		{"explicit overlap", "abcdef", ChunkOptions{MaxChars: 4, Overlap: intPointer(2)}, []string{"abcd", "cdef"}},
		{"larger overlap", "abcdef", ChunkOptions{MaxChars: 4, Overlap: intPointer(6)}, []string{"abcd", "bcde", "cdef"}},
		{"inclusive paragraph boundary", "abcde\n\nfgh", ChunkOptions{MaxChars: 5, Overlap: intPointer(0)}, []string{"abcde", "fgh"}},
		{"inclusive sentence boundary", "abcde. fgh", ChunkOptions{MaxChars: 5, Overlap: intPointer(0)}, []string{"abcde.", "fgh"}},
		{"empty long pieces", "\uFEFF   \n\n   ", ChunkOptions{MaxChars: 5, Overlap: intPointer(0)}, []string{}},
		{"UTF-16 size", "A🌍B", ChunkOptions{MaxChars: 3, Overlap: intPointer(0)}, []string{"A🌍", "B"}},
		{"preserved Unicode", "A🌍B", ChunkOptions{MaxChars: 2, Overlap: intPointer(0)}, []string{"A", "🌍", "B"}},
	} {
		t.Run(fixture.name, func(t *testing.T) {
			actual, err := ChunkText(fixture.text, fixture.options)
			if err != nil || actual == nil || !slices.Equal(actual, fixture.want) {
				t.Fatalf("chunks = %q, want %q: %v", actual, fixture.want, err)
			}
		})
	}
	if _, err := ChunkText(strings.Repeat("a", 1002), ChunkOptions{MaxChars: 1}); !errors.Is(err, ErrChunking) {
		t.Fatal("pathological overlap exceeded the work budget")
	}
}

func intPointer(value int) *int { return &value }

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
	query := AnswerInput{Collection: "go-qa", Question: "What is recorded?", PromptTemplate: "Request {{QUESTION}}\nExcerpts {{CONTEXT}}\nLiteral {{CONTEXT}} {{QUESTION}}", Model: "go-chat", Filters: filter}
	answer, err := pipeline.AnswerQuestion(ctx, query)
	if err != nil || answer.Answer != "Go data [1]" || len(answer.Sources) != 1 || answer.Sources[0].ID != ids[0] || answer.ContextTokens < 1 ||
		answer.Sources[0].Metadata["document_id"] != "go-doc" || chat.last.Temperature == nil || *chat.last.Temperature != 0.2 || chat.last.Model != "go-chat" ||
		!strings.Contains(*chat.last.Messages[1].Text, "literal {{QUESTION}} variable") ||
		!strings.HasPrefix(*chat.last.Messages[1].Text, "Request What is recorded?") ||
		!strings.HasSuffix(*chat.last.Messages[1].Text, "Literal {{CONTEXT}} {{QUESTION}}") {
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
	for _, template := range []string{"{{QUESTION}}", strings.Repeat("a", 64<<10) + "{{CONTEXT}}{{QUESTION}}"} {
		_, err := p.AnswerQuestion(t.Context(), AnswerInput{Collection: "go-limits", Question: "go-question", PromptTemplate: template})
		if !errors.Is(err, ErrPrompt) || chat.calls != 0 {
			t.Fatal("RAG called the model without grounded context or within an unbounded prompt")
		}
	}
	blank := New(nil, semanticsearch.Service{}, nil)
	for _, text := range []string{"", " \t\uFEFF "} {
		if ids, err := blank.IndexDocument(t.Context(), IndexInput{Collection: "go-limits", DocumentID: "go-blank", Text: text}); err != nil || ids == nil || len(ids) != 0 {
			t.Fatal("blank input reached the embedding provider")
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
	for _, sample := range []struct {
		id, text, group string
		chunking        ChunkOptions
		ids             []string
	}{
		{document, "The blue field station opens at 09:00 UTC on Tuesday.\n\nThe meeting location is the library.",
			"go-blue", ChunkOptions{MaxChars: 65, Overlap: intPointer(0)}, []string{document + "::0", document + "::1"}},
		{"go-rag-neighbor", "The green field station opens at 13:00 UTC on Wednesday.", "go-green",
			ChunkOptions{}, []string{"go-rag-neighbor::0"}},
	} {
		ids, err := p.IndexDocument(ctx, IndexInput{Collection: collection, DocumentID: sample.id, Text: sample.text,
			Chunking: sample.chunking, Metadata: map[string]any{"group": sample.group}})
		if err != nil || !slices.Equal(ids, sample.ids) {
			t.Fatal("live embeddings did not index the isolated document fixture")
		}
	}
	group := vectorstore.Filter{Field: "group", Operator: "eq", Value: "go-blue"}
	scoped := RetrievalInput{Collection: collection, Query: "Describe the blue field station and meeting location.", Filters: []vectorstore.Filter{group}}
	if hits, err := p.Retrieve(ctx, scoped); err != nil || len(hits) != 2 {
		t.Fatal("live retrieval did not return both isolated document chunks")
	}
	query := AnswerInput{Collection: collection, Question: "On which day does the blue field station open? Give its day and cite the source.",
		Filters: []vectorstore.Filter{group, {Field: "chunk_index", Operator: "eq", Value: 0}}}
	result, err := p.AnswerQuestion(ctx, query)
	if err != nil || len(result.Sources) != 1 || result.Sources[0].ID != document+"::0" || result.ContextTokens <= 0 ||
		!strings.Contains(strings.ToLower(result.Answer), "tuesday") || !strings.Contains(result.Answer, "[1]") {
		t.Fatal("live scoped retrieval and chat did not produce a grounded answer with citation")
	}
	if err := p.DeleteDocument(ctx, collection, document, 5); err != nil {
		t.Fatal("could not delete the isolated RAG document")
	}
	query.Filters = scoped.Filters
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
