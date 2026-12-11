package molecule

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/aiimage"
)

func TestHostedImageTransportAndOptionalOperations(t *testing.T) {
	const key = "go-image-transport-fixture"
	var requests, redirects atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/go-redirect-target" {
			redirects.Add(1)
			w.WriteHeader(http.StatusNoContent)
			return
		}
		requests.Add(1)
		var request aiimage.Generate
		if r.Header.Get("Authorization") != "Bearer "+key || json.NewDecoder(r.Body).Decode(&request) != nil {
			t.Error("the hosted image request lost its scoped authentication or body")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		switch request.Prompt {
		case "go-limit":
			w.Header().Set("Retry-After", "8")
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = w.Write([]byte(`{"errorKey":"broker.error.unrecognized","code":"broker.error.rateLimited","error":"` + key + `"}`))
		case "go-redirect":
			http.Redirect(w, r, "/go-redirect-target", http.StatusTemporaryRedirect)
		default:
			t.Error("unexpected hosted image request")
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	t.Cleanup(server.Close)
	t.Setenv("MOLECULE_API_KEY", "")
	provider, err := New(Config{ServicesURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	var failure *ServiceError
	if _, err = provider.Generate(ctx, aiimage.Generate{Prompt: "go-no-key"}); !errors.Is(err, aiimage.ErrCredentials) ||
		!errors.As(err, &failure) || failure.Status != 401 || failure.Key != "hostedServices.error.tokenInvalid" || requests.Load() != 0 {
		t.Fatal("hosted image without a key did not fail before making a request")
	}
	provider, err = New(Config{APIKey: key, ServicesURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	switch any(provider).(type) {
	case aiimage.DetailedProvider, aiimage.Editor, aiimage.Transformer, aiimage.Upscaler:
		t.Fatal("hosted image unexpectedly advertises an optional image capability")
	}
	if _, err = provider.Generate(ctx, aiimage.Generate{Prompt: "\ufeff\u00a0"}); !errors.Is(err, aiimage.ErrInput) || requests.Load() != 0 {
		t.Fatal("JavaScript whitespace passed prompt validation")
	}
	if _, err = provider.Generate(ctx, aiimage.Generate{Prompt: "go-limit"}); !errors.Is(err, aiimage.ErrUpstream) ||
		!errors.As(err, &failure) || failure.Status != 429 || failure.Key != "broker.error.rateLimited" ||
		failure.RetryAfter == nil || *failure.RetryAfter != 8*time.Second || strings.Contains(err.Error(), key) {
		t.Fatal("the hosted image refusal lost its status, retry delay, public key, or redaction")
	}
	if _, err = provider.Generate(ctx, aiimage.Generate{Prompt: "go-redirect"}); !errors.As(err, &failure) || failure.Status != 307 || redirects.Load() != 0 {
		t.Fatal("the hosted image request followed a redirect")
	}
	canceled, cancel := context.WithCancel(ctx)
	cancel()
	if _, err = provider.Generate(canceled, aiimage.Generate{Prompt: "go-canceled"}); !errors.Is(err, context.Canceled) || requests.Load() != 2 {
		t.Fatal("the hosted image request lost context cancellation")
	}
	server.Close()
	if _, err = provider.Generate(ctx, aiimage.Generate{Prompt: "go-unavailable"}); !errors.Is(err, aiimage.ErrUpstream) ||
		!errors.As(err, &failure) || failure.Status != 502 || failure.Key != "" {
		t.Fatal("the hosted image provider lost its redacted transport error")
	}
}

func TestHostedImagesEnforceLimitsAndPreserveApprovedResults(t *testing.T) {
	const picture = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR+QAAAAASUVORK5CYII="
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		if r.Method != http.MethodPost || r.URL.Path != "/api/v1/services/image-generation/generate" ||
			r.Header.Get("Authorization") != "Bearer go-fixture" {
			t.Error("unexpected hosted image endpoint or test credentials")
		}
		var payload map[string]any
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			t.Error("invalid hosted image payload")
			w.WriteHeader(400)
			return
		}
		if payload["style"] != nil || payload["responseFormat"] != nil {
			t.Error("client forwarded fields unsupported by hosted services")
		}
		w.Header().Set("Content-Type", "application/json")
		switch payload["prompt"] {
		case "go-allow":
			if payload["model"] != "gpt-image-1-mini" || payload["quality"] != "low" ||
				payload["size"] != "1024x1536" || payload["n"] != float64(1) {
				t.Error("incorrect permitted request fields")
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"model": "gpt-image-1-mini", "images": []any{
				map[string]any{"url": "https://signed.example.test/go-reference", "base64": picture, "revisedPrompt": "go-revised", "seed": 0},
			}})
		case "go-refused":
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"errorKey":"hostedServices.error.contentFlagged","error":"go-private-provider-body"}`))
		default:
			_, _ = w.Write([]byte(`{"model":"gpt-image-1-mini","images":[{}]}`))
		}
	}))
	defer server.Close()
	client, err := New(Config{APIKey: "go-fixture", ServicesURL: server.URL + "/api/v1/services/"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := New(Config{APIKey: "go-fixture", ServicesURL: "http://example.test/api/v1/services"}); err == nil {
		t.Fatal("public HTTP accepted for a credentialed hosted endpoint")
	}
	if _, supportsEdit := any(client).(aiimage.Editor); supportsEdit {
		t.Fatal("hosted image bond advertises unsupported editing")
	}
	_, err = client.Generate(t.Context(), aiimage.Generate{Prompt: strings.Repeat("😀", 1001)})
	var failure *ServiceError
	if !errors.Is(err, aiimage.ErrInput) || !errors.As(err, &failure) || failure.Status != 413 {
		t.Fatal("did not reject oversized UTF-16 prompt")
	}
	_, err = client.Generate(t.Context(), aiimage.Generate{Prompt: "go-allow", N: 5, Quality: "auto"})
	if !errors.Is(err, aiimage.ErrInput) || requests.Load() != 0 {
		t.Fatal("invalid options reached hosted services")
	}
	ok, err := client.Generate(t.Context(), aiimage.Generate{Prompt: "go-allow", Model: "gpt-image-1-mini", Quality: "low", Size: "1024x1536", N: 1,
		Style: "vivid", ResponseFormat: aiimage.URL})
	if err != nil || ok.Model != "gpt-image-1-mini" || len(ok.Images) != 1 || ok.Images[0].Base64 != picture ||
		ok.Images[0].RevisedPrompt != "go-revised" || ok.Images[0].Seed == nil || *ok.Images[0].Seed != 0 || ok.Images[0].URL != "" {
		t.Fatal("expected portable image data, revised prompt and seed")
	}
	_, err = client.Generate(t.Context(), aiimage.Generate{Prompt: "go-refused"})
	if !errors.Is(err, aiimage.ErrUpstream) || !errors.As(err, &failure) || failure.Status != 400 ||
		failure.Key != "hostedServices.error.contentFlagged" || strings.Contains(err.Error(), "go-private-provider-body") {
		t.Fatal("expected stable content refusal key without raw provider data")
	}
	_, err = client.Generate(t.Context(), aiimage.Generate{Prompt: "go-malformed"})
	if !errors.Is(err, aiimage.ErrNoImages) || !errors.As(err, &failure) || failure.Status != 502 || requests.Load() != 3 {
		t.Fatal("invalid hosted response was accepted")
	}
}
