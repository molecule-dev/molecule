package minimax

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"image"
	_ "image/jpeg"
	_ "image/png"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/aiimage"
)

func TestMiniMaxImageReferencesAndPartialOutcomes(t *testing.T) {
	const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR+QAAAAASUVORK5CYII="
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		if r.Method != http.MethodPost || r.Header.Get("Authorization") != "Bearer go-fixture" {
			t.Error("unexpected request method or test credentials")
		}
		var payload request
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			t.Error("could not parse MiniMax request")
			w.WriteHeader(400)
			return
		}
		switch r.URL.Path {
		case "/v1/images/generations":
			if payload.Model != HighspeedModel || payload.N != 1 || payload.Size != "" || !payload.Enhance || payload.Response != "b64_json" {
				t.Error("unexpected MiniMax generation parameters")
			}
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":{"code":101,"message":"go-private-provider-body"}}`))
		case "/v1/images/edits":
			if payload.Model != HighspeedModel || payload.N != 2 || payload.Size != "1024x768" || len(payload.Images) != 2 ||
				payload.Images[0].URL != "data:image/png;base64,"+png || payload.Images[1].URL != "https://images.example.test/go-reference" {
				t.Error("edit did not preserve ordered references")
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"data": []any{
				map[string]string{"b64_json": png},
				map[string]any{"error": map[string]string{"code": "content_policy"}},
			}})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	partial := 0
	client, err := New(Config{APIKey: "go-fixture", BaseURL: server.URL, DefaultModel: HighspeedModel,
		DisablePromptEnhanced: true, OnPartial: func(failed int) { partial += failed }})
	if err != nil {
		t.Fatal(err)
	}
	edited, err := client.Edit(t.Context(), aiimage.Edit{Prompt: "go-colors", Size: "1024x768", N: 2,
		Image: aiimage.Reference{Base64: png}, Images: []aiimage.Reference{{URL: "https://images.example.test/go-reference"}}})
	if err != nil || len(edited.Images) != 1 || edited.Images[0].Base64 != png || partial != 1 {
		t.Fatal("expected one successful MiniMax reference edit and one reported failure")
	}
	_, err = client.Generate(t.Context(), aiimage.Generate{Prompt: "go-colors", Size: "auto", ResponseFormat: aiimage.Base64})
	var upstream *Failure
	if !errors.Is(err, aiimage.ErrUpstream) || !errors.As(err, &upstream) || upstream.Status != http.StatusServiceUnavailable ||
		upstream.Code != "101" || strings.Contains(err.Error(), "go-private-provider-body") {
		t.Fatal("expected a sanitized MiniMax refusal")
	}
	_, err = client.Edit(t.Context(), aiimage.Edit{Prompt: "go-colors", Image: aiimage.Reference{URL: "https://127.0.0.8/go-reference"}})
	if !errors.Is(err, aiimage.ErrInput) {
		t.Fatal("loopback reference was not rejected")
	}
	_, err = client.Edit(t.Context(), aiimage.Edit{Prompt: "go-colors", Image: aiimage.Reference{Base64: png}, Mask: &aiimage.Reference{Base64: png}})
	if !errors.Is(err, aiimage.ErrInput) || requests.Load() != 2 {
		t.Fatal("invalid request reached the provider or non-idempotent request was retried")
	}
}

func TestMiniMaxImagesLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_AI_IMAGES") != "1" || os.Getenv("MINIMAX_API_KEY") == "" {
		t.Skip("MiniMax image verification requires configured credentials and explicit opt-in")
	}
	client, err := New(Config{BaseURL: "https://api.minimax.io", DefaultModel: HighspeedModel, Timeout: 150 * time.Second, DisablePromptEnhanced: true})
	if err != nil {
		t.Fatal("could not initialize MiniMax Images")
	}
	answer, err := client.Generate(t.Context(), aiimage.Generate{Prompt: "A single flat blue square centered on a blank yellow background. No text.", ResponseFormat: aiimage.Base64, Size: "1024x1024", N: 1})
	if err != nil {
		var status *Failure
		if errors.As(err, &status) {
			t.Fatalf("MiniMax Images refused the benign fixture (HTTP %d)", status.Status)
		}
		t.Fatal("MiniMax Images generation failed")
	}
	if len(answer.Images) != 1 || answer.Model != HighspeedModel {
		t.Fatal("expected one generated image from the configured model")
	}
	config, _, err := image.DecodeConfig(base64.NewDecoder(base64.StdEncoding, strings.NewReader(answer.Images[0].Base64)))
	if err != nil || config.Width < 1 || config.Height < 1 {
		t.Fatal("response was not a usable generated image")
	}
}
