package llm

import (
	"context"
	"errors"
	"os"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/ai/opencompat"
	openai "github.com/molecule-dev/molecule/go/bonds/embeddings/openai"
	"github.com/molecule-dev/molecule/go/bonds/vectorstore/memory"
	"github.com/molecule-dev/molecule/go/bonds/vectorstore/pgvector"
	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/airag"
	"github.com/molecule-dev/molecule/go/core/embeddings"
	"github.com/molecule-dev/molecule/go/core/vectorstore"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/aicompose"
	"github.com/molecule-dev/molecule/go/internal/dbtest"
	"github.com/molecule-dev/molecule/go/utilities/semanticsearch"
)

type fixtureEmbeddings struct {
	options []embeddings.Options
	faulty  bool
}

func (*fixtureEmbeddings) Name() string { return "go-test-embeddings" }
func (f *fixtureEmbeddings) Embed(_ context.Context, texts []string, opts embeddings.Options) (embeddings.Result, error) {
	f.options = append(f.options, opts)
	if f.faulty {
		return embeddings.Result{}, nil
	}
	out := embeddings.Result{Vectors: make([][]float64, len(texts))}
	for i, text := range texts {
		out.Vectors[i] = []float64{0, 1}
		if strings.Contains(text, "lapis") {
			out.Vectors[i] = []float64{1, 0}
		}
	}
	return out, nil
}

type fixtureChat struct {
	last  ai.Chat
	calls int
}

func (*fixtureChat) Name() string { return "go-test-chat" }
func (f *fixtureChat) Chat(_ context.Context, call ai.Chat, emit ai.Emit) error {
	f.last, f.calls = call, f.calls+1
	content := "go-lapis-42 [1]"
	if strings.Contains(*call.Messages[0].Text, "The context is empty") {
		content = "No relevant information was available."
	}
	if err := emit(ai.Event{Type: "text", Content: content}); err != nil {
		return err
	}
	return emit(ai.Event{Type: "done", Usage: &ai.Usage{InputTokens: 50, OutputTokens: 8}})
}

func TestLLMRAGGroundedRetrieval(t *testing.T) {
	reg := new(bond.Registry)
	search := semanticsearch.Service{}
	defaultChat := new(fixtureChat)
	provider := New(reg, search, defaultChat)
	if _, err := airag.RequireProvider(reg); !errors.Is(err, airag.ErrUnbonded) {
		t.Fatal("unconfigured RAG registry did not fail explicitly")
	}
	if err := airag.SetNamedProvider(reg, "go-rag", provider); err != nil || !airag.HasProvider(reg, "go-rag") {
		t.Fatal("RAG provider did not bond by name")
	}
	required, err := airag.RequireProvider(reg)
	if err != nil || required.Name() != "llm" {
		t.Fatal("the unique registered RAG provider did not resolve")
	}
	ctx := t.Context()
	if empty, err := required.Ingest(ctx, airag.IngestInput{}); err != nil || empty.Indexed != 0 {
		t.Fatal("empty indexing required model or storage")
	}
	embedder, store, chat := new(fixtureEmbeddings), new(memory.Provider), new(fixtureChat)
	for _, register := range []error{
		bond.Register[embeddings.Provider](reg, embeddings.Category, embedder),
		bond.Register[vectorstore.Provider](reg, vectorstore.Category, store),
		bond.RegisterNamed[ai.Provider](reg, ai.Category, "go-chat", chat),
	} {
		if register != nil {
			t.Fatal(register)
		}
	}
	input := airag.IngestInput{Collection: "go-rag", Model: "go-embedding-model", Documents: []airag.Document{
		{ID: "go-relevant", Text: "The lapis designation is go-lapis-42.", Metadata: map[string]any{"team": "go-blue"}},
		{ID: "go-unrelated", Text: "This is a separate fern recipe.", Metadata: map[string]any{"team": "go-green"}},
	}}
	indexed, err := required.Ingest(ctx, input)
	if err != nil || indexed != (airag.IngestResult{Indexed: 2, Dimension: 2}) || len(embedder.options) != 1 ||
		embedder.options[0].InputType != embeddings.DocumentInput || embedder.options[0].Model != "go-embedding-model" {
		t.Fatal("semantic search did not create its collection and embed the corpus with the requested model")
	}
	threshold := 0.9
	query := airag.QueryInput{Collection: input.Collection, Query: "What is the lapis designation?", TopK: 2,
		MinScore: &threshold, Filters: []vectorstore.Filter{{Field: "team", Operator: "eq", Value: "go-blue"}},
		Provider: "go-chat", Model: "go-answer", System: "Give a short answer."}
	answer, err := provider.Query(ctx, query)
	if err != nil || answer.Answer != "go-lapis-42 [1]" || len(answer.Sources) != 1 || answer.Sources[0].ID != "go-relevant" || answer.Usage == nil ||
		answer.Usage.OutputTokens != 8 || chat.calls != 1 || defaultChat.calls != 0 || !chat.last.NonStreaming || chat.last.Model != "go-answer" ||
		!strings.Contains(*chat.last.Messages[0].Text, query.System) || !strings.Contains(*chat.last.Messages[1].Text, "[1] The lapis designation") ||
		embedder.options[1].InputType != embeddings.QueryInput {
		t.Fatalf("RAG lost grounds, filters, named chat choice or usage: %v", err)
	}
	if err := provider.Remove(ctx, airag.RemoveInput{Collection: input.Collection, IDs: []string{"go-relevant"}}); err != nil {
		t.Fatal(err)
	}
	declined, err := provider.Query(ctx, query)
	if err != nil || declined.Answer != "No relevant information was available." || len(declined.Sources) != 0 {
		t.Fatalf("no-source query did not instruct the model to decline: %v", err)
	}
	query.Provider = "go-unregistered"
	if _, err := provider.Query(ctx, query); !errors.Is(err, aicompose.ErrProvider) {
		t.Fatal("unknown explicitly selected chat provider used a default")
	}
	embedder.faulty = true
	if _, err := provider.Ingest(ctx, airag.IngestInput{Collection: "go-malformed", Documents: input.Documents}); !errors.Is(err, semanticsearch.ErrEmbedding) {
		t.Fatal("mismatched embeddings could reach the vector store")
	}
	if collections, err := store.Collections(ctx); err != nil || len(collections) != 1 {
		t.Fatal("invalid embeddings created a database collection")
	}
}

func TestOpenAIPGVectorRAGLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_AI_COMPOSITION") != "1" || os.Getenv("OPENAI_API_KEY") == "" {
		t.Skip("requires opted-in OpenAI embeddings and chat credentials")
	}
	ctx := t.Context()
	store, err := pgvector.Open(ctx, pgvector.Config{URL: dbtest.PostgreSQLURL(t)})
	if err != nil {
		t.Fatal("could not create a scoped pgvector verifier")
	}
	t.Cleanup(store.Close)
	embedder, err := openai.New(openai.Config{DefaultModel: "text-embedding-3-small", Dimensions: 64, BaseURL: "https://api.openai.com"})
	if err != nil {
		t.Fatal("could not initialize OpenAI embeddings")
	}
	chat, err := opencompat.New(opencompat.Config{Name: "openai", Endpoint: "https://api.openai.com/v1/chat/completions",
		DefaultModel: "gpt-4.1-mini", APIKey: os.Getenv("OPENAI_API_KEY")})
	if err != nil {
		t.Fatal("could not initialize OpenAI chat")
	}
	provider := New(nil, semanticsearch.Service{Embeddings: embedder, Vectors: store}, chat)
	const collection = "go-live-rag"
	indexed, err := provider.Ingest(ctx, airag.IngestInput{Collection: collection, Documents: []airag.Document{
		{ID: "go-corpus-lapis", Text: "The calibration designation for the fictional lapis station is go-lapis-42.", Metadata: map[string]any{"tenant": "go-test"}},
		{ID: "go-corpus-fern", Text: "The fictional fern inventory consists of four empty pots.", Metadata: map[string]any{"tenant": "go-other-test"}},
	}})
	if err != nil || indexed.Indexed != 2 || indexed.Dimension != 64 {
		t.Fatal("live embedding and pgvector ingestion did not pass")
	}
	answer, err := provider.Query(ctx, airag.QueryInput{Collection: collection, Query: "What is the lapis station's calibration designation?",
		TopK: 1, Filters: []vectorstore.Filter{{Field: "tenant", Operator: "eq", Value: "go-test"}}, System: "Reply with the exact designation and its citation."})
	if err != nil || !strings.Contains(answer.Answer, "go-lapis-42") || !strings.Contains(answer.Answer, "[1]") ||
		len(answer.Sources) != 1 || answer.Sources[0].ID != "go-corpus-lapis" || answer.Usage == nil || answer.Usage.OutputTokens == 0 {
		t.Fatal("live OpenAI and pgvector RAG did not return the expected synthetic citation and usage")
	}
	if err := provider.Remove(ctx, airag.RemoveInput{Collection: collection, IDs: []string{"go-corpus-lapis", "go-corpus-fern"}}); err != nil {
		t.Fatal("live pgvector removal did not pass")
	}
}

func TestPGVectorSemanticSearchLive(t *testing.T) {
	ctx := t.Context()
	store, err := pgvector.Open(ctx, pgvector.Config{URL: dbtest.PostgreSQLURL(t)})
	if err != nil {
		t.Fatal("could not create an isolated vector database for semantic search")
	}
	t.Cleanup(store.Close)
	search := semanticsearch.Service{Embeddings: new(fixtureEmbeddings), Vectors: store}
	const collection = "go-semantic-live"
	documents := []semanticsearch.Document{
		{ID: "go-specific", Text: "The lapis beacon is blue.", Metadata: map[string]any{"team": "go-private"}},
		{ID: "go-other", Text: "The fern is green.", Metadata: map[string]any{"team": "go-public"}},
	}
	if result, err := search.IndexDocuments(ctx, semanticsearch.IndexInput{Collection: collection, Documents: documents}); err != nil || result.Indexed != 2 || result.Dimension != 2 {
		t.Fatal("semantic search did not initialize the live vector collection")
	}
	query := semanticsearch.Query{Collection: collection, Query: "lapis", TopK: 1,
		Filters: []vectorstore.Filter{{Field: "team", Operator: "eq", Value: "go-private"}}}
	if results, err := search.Search(ctx, query); err != nil || len(results) != 1 || results[0].ID != "go-specific" ||
		results[0].Content == nil || *results[0].Content != documents[0].Text || results[0].Score != 1 {
		t.Fatal("live score, stored text or tenant filter did not match the semantic read")
	}
	if err := search.RemoveDocuments(ctx, semanticsearch.RemoveInput{Collection: collection, IDs: []string{"go-specific"}}); err != nil {
		t.Fatal("semantic removal failed on the live vector collection")
	}
	if results, err := search.Search(ctx, query); err != nil || len(results) != 0 {
		t.Fatal("removed document still appeared under the tenant filter")
	}
}
