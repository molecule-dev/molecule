package app

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/aidecisions/laya"
	hostedimage "github.com/molecule-dev/molecule/go/bonds/aiimage/molecule"
	openaispeech "github.com/molecule-dev/molecule/go/bonds/aispeech/openai"
	hostedsummary "github.com/molecule-dev/molecule/go/bonds/aisummary/molecule"
	"github.com/molecule-dev/molecule/go/bonds/aivideo/minimax"
	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/bonds/embeddings/openai"
	"github.com/molecule-dev/molecule/go/bonds/translation/google"
	"github.com/molecule-dev/molecule/go/bonds/vectorstore/memory"
	"github.com/molecule-dev/molecule/go/core/aidecisions"
	"github.com/molecule-dev/molecule/go/core/aiimage"
	"github.com/molecule-dev/molecule/go/core/aispeech"
	"github.com/molecule-dev/molecule/go/core/aisummary"
	"github.com/molecule-dev/molecule/go/core/aivideo"
	"github.com/molecule-dev/molecule/go/core/embeddings"
	"github.com/molecule-dev/molecule/go/core/translation"
	"github.com/molecule-dev/molecule/go/core/vectorstore"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestAppHostedTextAndImageBonds(t *testing.T) {
	ctx := t.Context()
	t.Setenv("MOLECULE_API_KEY", "go-ambient-fixture-key")
	pool, err := sqlite.Open(ctx, filepath.Join(t.TempDir(), "go-hosted-bonds.sqlite"))
	if err != nil {
		t.Fatal("could not initialize the application database")
	}
	t.Cleanup(func() { _ = pool.Close() })
	const key = "go-hosted-app-fixture"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var input map[string]any
		if r.Header.Get("Authorization") != "Bearer "+key || r.Method != http.MethodPost || json.NewDecoder(r.Body).Decode(&input) != nil {
			t.Error("hosted app bond used an unexpected endpoint, key, or request body")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		switch r.URL.Path {
		case "/go-services/summarization/summarize":
			if input["text"] != "go-summary-fixture" {
				t.Error("application did not use its configured typed summarizer")
			}
			_, _ = io.WriteString(w, `{"summary":"go-summary","withinCap":true}`)
		case "/go-services/image-generation/generate":
			if input["prompt"] != "go-image-fixture" {
				t.Error("application did not use its configured typed image generator")
			}
			_, _ = io.WriteString(w, `{"model":"gpt-image-1-mini","images":[{"base64":"aGVsbG8=","url":"https://example.invalid/go-opaque"}]}`)
		default:
			t.Error("hosted app configuration called an unregistered loopback operation")
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(server.Close)
	base := Config{Database: pool, JWTSecret: strings.Repeat("a", 40), Resources: []Resource{}}
	plain, err := New(ctx, base)
	if err != nil || aisummary.HasProvider(plain.Registry()) || aiimage.HasProvider(plain.Registry()) {
		t.Fatal("the application installed an ambient hosted provider")
	}
	base.RequiredSingletons = []string{aisummary.Category, aiimage.Category}
	var missing *bond.UnsatisfiedRequirements
	if noRuntime, err := New(ctx, base); noRuntime != nil || !errors.As(err, &missing) || len(missing.Missing) != 2 {
		t.Fatal("application startup did not report both unconfigured hosted bonds")
	}
	base.AISummarization, err = hostedsummary.New(hostedsummary.Config{APIKey: key, ServicesURL: server.URL + "/go-services"})
	if err != nil {
		t.Fatal(err)
	}
	base.AIImageGeneration, err = hostedimage.New(hostedimage.Config{APIKey: key, ServicesURL: server.URL + "/go-services"})
	if err != nil {
		t.Fatal(err)
	}
	active, err := New(ctx, base)
	if err != nil {
		t.Fatal(err)
	}
	textProvider, err := aisummary.RequireProvider(active.Registry())
	if err != nil || textProvider != base.AISummarization {
		t.Fatal("the application registry did not retain its typed summarizer")
	}
	imageProvider, err := aiimage.RequireProvider(active.Registry())
	if err != nil || imageProvider != base.AIImageGeneration {
		t.Fatal("the application registry did not retain its typed image generator")
	}
	text, err := textProvider.Summarize(ctx, aisummary.Input{Text: "go-summary-fixture"})
	if err != nil || text.Summary != "go-summary" || text.WithinCap == nil || !*text.WithinCap {
		t.Fatal("the scoped summarizer did not return its typed text and metadata")
	}
	image, err := imageProvider.Generate(ctx, aiimage.Generate{Prompt: "go-image-fixture"})
	if err != nil || len(image.Images) != 1 || image.Images[0].Base64 != "aGVsbG8=" || image.Images[0].URL != "" {
		t.Fatal("the scoped image generator did not return its portable image")
	}
	if aisummary.HasProvider(plain.Registry()) || aiimage.HasProvider(plain.Registry()) {
		t.Fatal("the hosted providers crossed application registry boundaries")
	}
}

func TestAppAIProviderBonds(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-ai-bonds.sqlite"))
	if err != nil {
		t.Fatal("could not create the application database")
	}
	defer pool.Close()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/embeddings":
			var request struct {
				Input      []string `json:"input"`
				Dimensions int      `json:"dimensions"`
			}
			if r.Method != http.MethodPost || r.Header.Get("Authorization") != "Bearer go-fixture-embedding" ||
				json.NewDecoder(r.Body).Decode(&request) != nil || len(request.Input) != 1 || request.Input[0] != "go-search" || request.Dimensions != 2 {
				t.Error("resolved embeddings provider produced an unexpected request")
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			_, _ = io.WriteString(w, `{"data":[{"index":0,"embedding":[0.25,0.75]}],"model":"go-fixture-model","usage":{"prompt_tokens":1,"total_tokens":1}}`)
		case "/language/translate/v2":
			var request struct {
				Target string   `json:"target"`
				Text   []string `json:"q"`
			}
			if r.Method != http.MethodPost || json.NewDecoder(r.Body).Decode(&request) != nil ||
				len(request.Text) != 1 || request.Target != "fr" {
				t.Error("resolved translation provider produced an unexpected request")
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			_, _ = io.WriteString(w, `{"data":{"translations":[{"translatedText":"bonjour","detectedSourceLanguage":"en"}]}}`)
		case "/v1/systemone":
			var request struct {
				State     string
				Questions map[string]struct{ Type string }
			}
			if r.Method != http.MethodPost || r.Header.Get("Authorization") != "Bearer go-fixture-decisions" ||
				json.NewDecoder(r.Body).Decode(&request) != nil || request.State != "go-invoice" || request.Questions["billing"].Type != "noul" {
				t.Error("resolved decisions provider produced an unexpected request")
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			_, _ = io.WriteString(w, `{"answers":{"billing":{"noul":0.75}}}`)
		default:
			t.Error("resolved provider called an unknown endpoint")
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	embedder, err := openai.New(openai.Config{BaseURL: server.URL, APIKey: "go-fixture-embedding"})
	if err != nil {
		t.Fatal("could not configure the isolated embeddings fixture")
	}
	translator, err := google.New(google.Config{BaseURL: server.URL, APIKey: "go-fixture-translation"})
	if err != nil {
		t.Fatal("could not configure the isolated translation fixture")
	}
	vectors := new(memory.Provider)
	decisions := laya.New(laya.Config{BaseURL: server.URL, APIKey: "go-fixture-decisions"})
	config := Config{Database: pool, JWTSecret: strings.Repeat("a", 40), Resources: []Resource{},
		RequiredSingletons: []string{aidecisions.Category, embeddings.Category, translation.Category, vectorstore.Category}}
	if runtime, err := New(t.Context(), config); runtime != nil || err == nil {
		t.Fatal("application boot accepted missing required AI providers")
	} else {
		var missing *bond.UnsatisfiedRequirements
		if !errors.As(err, &missing) || len(missing.Missing) != 4 {
			t.Fatal("application startup did not report all missing AI bonds together")
		}
	}
	config.Embeddings, config.Translation, config.VectorStore = embedder, translator, vectors
	config.Decisions = decisions
	runtime, err := New(t.Context(), config)
	if err != nil {
		t.Fatal("application could not start with its configured AI bonds")
	}
	registry := runtime.Registry()
	if len(runtime.Secrets().Definitions([]string{"LAYA_URL", "LAYA_API_KEY"})) != 2 {
		t.Fatal("application did not capture its decision provider's configuration declarations")
	}
	ctx := t.Context()
	activeEmbedder, err := embeddings.RequireProvider(registry)
	if err != nil || activeEmbedder != embedder || !embeddings.HasProvider(registry) {
		t.Fatal("application did not retain its typed embeddings bond")
	}
	activeTranslation, err := translation.RequireProvider(registry)
	if err != nil || activeTranslation != translator || !translation.HasProvider(registry) {
		t.Fatal("application did not retain its typed translation bond")
	}
	activeStore, err := vectorstore.RequireProvider(registry)
	if err != nil || activeStore != vectors || !vectorstore.HasProvider(registry) {
		t.Fatal("application did not retain its typed vector store bond")
	}
	activeDecisions, err := aidecisions.RequireProvider(registry)
	if err != nil || activeDecisions != decisions {
		t.Fatal("application did not retain its typed decisions bond")
	}
	result, err := activeDecisions.Decide(ctx, aidecisions.Input{State: aidecisions.TextState("go-invoice"),
		Questions: map[string]aidecisions.Question{"billing": aidecisions.YesNo("Is this about an invoice?", "", "")}})
	if yes, valid := result.Answers["billing"].(aidecisions.YesNoAnswer); err != nil || !valid || !yes.Answer || yes.Probability != 0.75 {
		t.Fatal("application-scoped decision did not decode its typed answer")
	}
	query, err := embeddings.EmbedQuery(ctx, activeEmbedder, "go-search", embeddings.Options{Dimensions: 2})
	if err != nil || len(query) != 2 {
		t.Fatal("resolved embeddings provider did not return a vector")
	}
	translated, err := activeTranslation.Translate(ctx, translation.Request{Texts: []string{"hello"}, TargetLang: "fr"})
	if err != nil || len(translated.Translations) != 1 || translated.Translations[0].Text != "bonjour" || translated.Translations[0].DetectedSourceLang != "en" {
		t.Fatal("resolved translation provider did not preserve translation and language")
	}
	collection := vectorstore.Collection{Name: "go-ai-bonds", Dimension: len(query)}
	if activeStore.Create(ctx, collection) != nil || activeStore.Create(ctx, collection) != nil ||
		activeStore.Upsert(ctx, collection.Name, []vectorstore.Record{{ID: "go-record", Embedding: query}}) != nil {
		t.Fatal("resolved vector provider did not persist the embedding idempotently")
	}
	if matches, err := activeStore.Query(ctx, vectorstore.Query{Collection: collection.Name, Embedding: query}); err != nil ||
		len(matches) != 1 || matches[0].Record.ID != "go-record" || matches[0].Score < 0.999 {
		t.Fatal("the application could not query its newly inserted embedding")
	}
	isolated := new(bond.Registry)
	if err := bond.RegisterNamed(isolated, vectorstore.Category, "go-named", vectors); err != nil {
		t.Fatal("could not register a named fixture provider")
	}
	if _, err := vectorstore.RequireProvider(isolated); !errors.Is(err, vectorstore.ErrUnbonded) || vectorstore.HasProvider(isolated) {
		t.Fatal("typed default accessor picked a named provider implicitly")
	}
	if embeddings.SetProvider(isolated, embedder) != nil || translation.SetProvider(isolated, translator) != nil || vectorstore.SetProvider(isolated, vectors) != nil ||
		!embeddings.HasProvider(isolated) || !translation.HasProvider(isolated) || !vectorstore.HasProvider(isolated) {
		t.Fatal("explicit typed accessors did not register defaults on an independent registry")
	}
}

type speechNameWithoutCapability string

func (name speechNameWithoutCapability) Name() string { return string(name) }

func TestAppSpeechAndVideoBonds(t *testing.T) {
	pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "go-media-bonds.sqlite"))
	if err != nil {
		t.Fatal("could not create the media bond application database")
	}
	defer pool.Close()
	config := Config{Database: pool, JWTSecret: strings.Repeat("a", 40), Resources: []Resource{},
		RequiredSingletons: []string{aispeech.Category, aivideo.Category}, Speech: speechNameWithoutCapability("go-invalid")}
	if runtime, err := New(t.Context(), config); runtime != nil || !errors.Is(err, aispeech.ErrCapability) {
		t.Fatal("application accepted a speech provider with no supported operations")
	}
	speech, err := openaispeech.New(openaispeech.Config{APIKey: "go-bonded-speech-key", BaseURL: "http://127.0.0.1:1"})
	if err != nil {
		t.Fatal("could not initialize the isolated speech contract fixture")
	}
	video := minimax.New(minimax.Config{APIKey: "go-bonded-video-key", BaseURL: "http://127.0.0.1:1"})
	config.Speech, config.Video = speech, video
	runtime, err := New(t.Context(), config)
	if err != nil {
		t.Fatal("application failed startup with the required typed media bonds")
	}
	activeSpeech, err := aispeech.RequireProvider(runtime.Registry())
	if err != nil || activeSpeech != speech || !aispeech.HasProvider(runtime.Registry()) {
		t.Fatal("app lost its configured speech provider")
	}
	if _, ok := activeSpeech.(aispeech.Transcriber); !ok {
		t.Fatal("typed speech provider did not retain its transcription capability")
	}
	activeVideo, err := aivideo.RequireProvider(runtime.Registry())
	if err != nil || activeVideo != video || !aivideo.HasProvider(runtime.Registry()) {
		t.Fatal("app lost its configured video provider")
	}
	if _, ok := activeVideo.(aivideo.Upscaler); ok {
		t.Fatal("video provider advertised an unsupported capability")
	}
}
