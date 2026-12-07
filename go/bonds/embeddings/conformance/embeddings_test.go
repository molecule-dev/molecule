package conformance_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/png"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/embeddings/gemini"
	"github.com/molecule-dev/molecule/go/bonds/embeddings/molecule"
	"github.com/molecule-dev/molecule/go/bonds/embeddings/openai"
	"github.com/molecule-dev/molecule/go/core/embeddings"
)

func TestOpenAIProtocol(t *testing.T) {
	var requests atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Input      []string `json:"input"`
			Model      string   `json:"model"`
			Encoding   string   `json:"encoding_format"`
			Dimensions int      `json:"dimensions"`
		}
		if r.Method != "POST" || r.URL.Path != "/v1/embeddings" || r.Header.Get("Authorization") != "Bearer fixture" ||
			json.NewDecoder(r.Body).Decode(&body) != nil || body.Model != "fixture-model" || body.Encoding != "float" || body.Dimensions != 2 {
			t.Error("unexpected OpenAI request")
			w.WriteHeader(400)
			return
		}
		switch requests.Add(1) {
		case 1:
			w.Header().Set("Retry-After", "0")
			w.WriteHeader(429)
		case 2:
			if len(body.Input) != 2 || body.Input[0] != "go-alpha" || body.Input[1] != "go-beta" {
				t.Error("first request lost input order")
			}
			_, _ = w.Write([]byte(`{"model":"fixture-model","data":[{"index":1,"embedding":[0,1]},{"index":0,"embedding":[1,0]}],"usage":{"prompt_tokens":2,"total_tokens":3}}`))
		case 3:
			if len(body.Input) != 1 || body.Input[0] != "go-gamma" {
				t.Error("final batch lost its input")
			}
			_, _ = w.Write([]byte(`{"model":"fixture-model","data":[{"index":0,"embedding":[2,0]}],"usage":{"prompt_tokens":1,"total_tokens":2}}`))
		default:
			_, _ = w.Write([]byte(`{"data":[{"index":0,"embedding":[1,0]},{"index":0,"embedding":[0,1]}]}`))
		}
	}))
	defer srv.Close()
	provider, err := openai.New(openai.Config{BaseURL: srv.URL, APIKey: "fixture", BatchSize: 2, DefaultModel: "fixture-model", Dimensions: 2})
	if err != nil {
		t.Fatal(err)
	}
	if empty, err := provider.Embed(t.Context(), nil, embeddings.Options{}); err != nil || empty.Vectors == nil || requests.Load() != 0 {
		t.Fatal("empty batch did not return an empty result without a request")
	}
	out, err := provider.Embed(t.Context(), []string{"go-alpha", "go-beta", "go-gamma"}, embeddings.Options{})
	if err != nil || len(out.Vectors) != 3 || out.Vectors[0][0] != 1 || out.Vectors[1][1] != 1 || out.Vectors[2][0] != 2 ||
		out.Usage.PromptTokens != 3 || out.Usage.TotalTokens != 5 {
		t.Fatalf("OpenAI batching, indexing, retry, or usage failed: %v", err)
	}
	if _, err := provider.Embed(t.Context(), []string{"go-invalid", "go-duplicate"}, embeddings.Options{}); err == nil {
		t.Fatal("duplicate vector indexes passed validation")
	}
}

func TestGeminiProtocol(t *testing.T) {
	var requests atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		call := requests.Add(1)
		var body struct {
			Requests []struct {
				Model   string `json:"model"`
				Content struct {
					Parts []map[string]json.RawMessage `json:"parts"`
				} `json:"content"`
			} `json:"requests"`
		}
		if r.Method != "POST" || r.URL.Path != "/v1beta/models/gemini-embedding-2:batchEmbedContents" || r.Header.Get("X-Goog-Api-Key") != "fixture" ||
			json.NewDecoder(r.Body).Decode(&body) != nil || len(body.Requests) != 1 || body.Requests[0].Model != "models/gemini-embedding-2" {
			t.Error("unexpected Gemini request")
			w.WriteHeader(400)
			return
		}
		parts := body.Requests[0].Content.Parts
		switch call {
		case 1:
			w.Header().Set("Retry-After", "0")
			w.WriteHeader(503)
			return
		case 2:
			if len(parts) != 1 || string(parts[0]["text"]) != `"task: question answering | query: go-question"` {
				t.Error("query task prefix was not sent")
			}
		case 3:
			if len(parts) != 3 || string(parts[0]["text"]) != `"title: none | text: go-caption"` ||
				string(parts[1]["inline_data"]) != `{"mime_type":"image/png","data":"AQI="}` ||
				string(parts[2]["file_data"]) != `{"mime_type":"audio/wav","file_uri":"gs://go-fixtures/go-sound.wav"}` {
				t.Error("multimodal input did not remain a single vector request")
			}
		}
		_, _ = w.Write([]byte(`{"embeddings":[{"values":[0,1]}],"usageMetadata":{"promptTokenCount":4}}`))
	}))
	defer srv.Close()
	provider, err := gemini.New(gemini.Config{BaseURL: srv.URL + "/v1beta", APIKey: "fixture", BatchSize: 1})
	if err != nil {
		t.Fatal(err)
	}
	result, err := provider.Embed(t.Context(), []string{"go-question"}, embeddings.Options{Task: embeddings.QuestionAnswering, InputType: embeddings.QueryInput})
	if err != nil || len(result.Vectors) != 1 || result.Usage.TotalTokens != 4 {
		t.Fatalf("Gemini text request or retry failed: %v", err)
	}
	result, err = provider.EmbedContent(t.Context(), []embeddings.Content{{
		Text: "go-caption <|image|> <|audio|>", Image: &embeddings.Media{MIMEType: "image/png", Bytes: []byte{1, 2}},
		Audio: &embeddings.Media{MIMEType: "audio/wav", URI: "gs://go-fixtures/go-sound.wav"},
	}}, embeddings.Options{})
	if err != nil || len(result.Vectors) != 1 || len(provider.Modalities()) != 4 {
		t.Fatalf("Gemini multimodal contract failed: %v", err)
	}
	if _, err := provider.EmbedContent(t.Context(), []embeddings.Content{{Image: &embeddings.Media{Bytes: []byte{1}}}}, embeddings.Options{}); err == nil || requests.Load() != 3 {
		t.Fatal("invalid media reached the Gemini endpoint")
	}
}

func TestMoleculeProtocol(t *testing.T) {
	var requests atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Inputs []string `json:"input"`
			Model  string   `json:"model"`
		}
		if r.Method != "POST" || r.URL.Path != "/api/v1/services/embeddings/embed" || r.Header.Get("Authorization") != "Bearer fixture" ||
			json.NewDecoder(r.Body).Decode(&body) != nil || len(body.Inputs) == 0 || body.Model != "text-embedding-3-small" {
			t.Error("unexpected Molecule service request")
			w.WriteHeader(400)
			return
		}
		call := requests.Add(1)
		if call == 3 {
			w.WriteHeader(402)
			_, _ = w.Write([]byte(`{"error":"private fixture text","errorKey":"broker.error.budgetExceeded"}`))
			return
		}
		if call == 1 && len(body.Inputs) != 256 || call == 2 && len(body.Inputs) != 1 {
			t.Error("hosted service batch limit was missed")
		}
		result := embeddings.Result{Model: "fixture-served", Usage: embeddings.Usage{PromptTokens: 2, TotalTokens: 2}}
		for range body.Inputs {
			result.Vectors = append(result.Vectors, []float64{1})
		}
		_ = json.NewEncoder(w).Encode(result)
	}))
	defer srv.Close()
	if _, err := molecule.New(molecule.Config{ServicesURL: "http://public.example", APIKey: "fixture"}); err == nil {
		t.Fatal("public cleartext hosted endpoint accepted")
	}
	provider, err := molecule.New(molecule.Config{ServicesURL: srv.URL + "/api/v1/services", APIKey: "fixture"})
	if err != nil {
		t.Fatal(err)
	}
	inputs := make([]string, 257)
	for i := range inputs {
		inputs[i] = "go-hosted"
	}
	result, err := provider.Embed(t.Context(), inputs, embeddings.Options{})
	if err != nil || len(result.Vectors) != 257 || result.Usage.TotalTokens != 4 || result.Model != "fixture-served" {
		t.Fatalf("hosted batching contract failed: %v", err)
	}
	var serviceErr *molecule.ServiceError
	_, err = provider.Embed(t.Context(), []string{"go-over-budget"}, embeddings.Options{})
	if !errors.As(err, &serviceErr) || serviceErr.Key != "broker.error.budgetExceeded" || strings.Contains(err.Error(), "private fixture") {
		t.Fatal("service error contract exposed a response body or lost its error key")
	}
	_, err = provider.Embed(t.Context(), []string{"go-valid", strings.Repeat("🎵", 16001)}, embeddings.Options{})
	if !errors.As(err, &serviceErr) || serviceErr.Status != http.StatusRequestEntityTooLarge || requests.Load() != 3 {
		t.Fatal("oversized UTF-16 input reached the service")
	}
}

func TestEmbeddingsVendorsLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_LIVE_AI") != "1" {
		t.Skip("set MOLECULE_TEST_LIVE_AI=1 for bounded embeddings calls")
	}
	for _, fixture := range []struct {
		name, binding string
		provider      func(string) (embeddings.Provider, error)
	}{
		{"openai", "OPENAI_API_KEY", func(key string) (embeddings.Provider, error) {
			return openai.New(openai.Config{APIKey: key})
		}},
		{"gemini", "GOOGLE_AI_API_KEY", func(key string) (embeddings.Provider, error) {
			return gemini.New(gemini.Config{APIKey: key})
		}},
		{"molecule", "MOLECULE_API_KEY", func(key string) (embeddings.Provider, error) {
			return molecule.New(molecule.Config{APIKey: key})
		}},
	} {
		t.Run(fixture.name, func(t *testing.T) {
			t.Parallel()
			key := os.Getenv(fixture.binding)
			if key == "" {
				t.Skip("credential binding is absent")
			}
			provider, err := fixture.provider(key)
			if err != nil {
				t.Fatal("live embedding configuration is invalid")
			}
			ctx, cancel := context.WithTimeout(t.Context(), 35*time.Second)
			defer cancel()
			result, err := provider.Embed(ctx, []string{"go-sandbox lake", "go-sandbox forest"}, embeddings.Options{Dimensions: 128})
			if err != nil || len(result.Vectors) != 2 || len(result.Vectors[0]) != 128 || len(result.Vectors[1]) != 128 {
				t.Fatalf("live embedding request failed its contract: %v", err)
			}
			if multimodal, ok := provider.(embeddings.MultimodalProvider); ok {
				var encoded bytes.Buffer
				pixels := image.NewRGBA(image.Rect(0, 0, 96, 96))
				for y := range 96 {
					for x := range 96 {
						pixels.SetRGBA(x, y, color.RGBA{R: uint8(x * 2), G: uint8(y * 2), B: 100, A: 255})
					}
				}
				if err := png.Encode(&encoded, pixels); err != nil {
					t.Fatal("could not generate multimodal fixture")
				}
				result, err := multimodal.EmbedContent(ctx, []embeddings.Content{{
					Text: "go-sandbox gradient", Image: &embeddings.Media{MIMEType: "image/png", Bytes: encoded.Bytes()},
				}}, embeddings.Options{Dimensions: 128})
				if err != nil || len(result.Vectors) != 1 || len(result.Vectors[0]) != 128 {
					t.Fatalf("live multimodal embedding failed its contract: %v", err)
				}
			}
		})
	}
}
