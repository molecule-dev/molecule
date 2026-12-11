package openai

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/core/moderation"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

func TestOpenAIModerationProtocol(t *testing.T) {
	var hits atomic.Int32
	testImage := []byte{5, 6, 9}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request struct {
			Model string  `json:"model"`
			Input []input `json:"input"`
		}
		if r.URL.Path != "/v1/moderations" || r.Method != "POST" || r.Header.Get("Authorization") != "Bearer go-openai-key" ||
			json.NewDecoder(r.Body).Decode(&request) != nil || request.Model != "omni-moderation-latest" || len(request.Input) != 1 {
			t.Error("invalid OpenAI moderation wire request")
			w.WriteHeader(400)
			return
		}
		item := request.Input[0]
		hits.Add(1)
		if item.Type == "image_url" && (item.Image == nil || item.Image.URL != "data:image/png;base64,"+base64.StdEncoding.EncodeToString(testImage)) {
			t.Error("OpenAI image did not use an inline data URL")
		}
		if item.Text == "go-refusal" {
			w.WriteHeader(429)
			fmt.Fprint(w, `{"message":"go-openai-key"}`)
			return
		}
		fmt.Fprint(w, `{"results":[{"flagged":true,"categories":{"a":true,"z":false,"y":false},"category_scores":{"z":0.6,"y":0.6,"a":0.1}}]}`)
	}))
	defer server.Close()
	client, err := New(Config{BaseURL: server.URL + "/v1/", APIKey: "go-openai-key"})
	if err != nil {
		t.Fatal(err)
	}
	defaultResult, err := client.Check(t.Context(), "go-text", moderation.Options{})
	if err != nil || !defaultResult.Flagged || len(defaultResult.Categories) != 3 || defaultResult.Categories[0].Category != "z" ||
		defaultResult.Categories[0].Flagged || !defaultResult.Categories[2].Flagged {
		t.Fatal("moderation ordering or provider-native flags changed")
	}
	threshold := 0.6
	filtered, err := client.CheckImage(t.Context(), testImage, moderation.ImageOptions{MIMEType: "image/png", Options: moderation.Options{Threshold: &threshold, Categories: []string{"y"}}})
	if err != nil || !filtered.Flagged || len(filtered.Categories) != 1 || filtered.Categories[0].Category != "y" || filtered.Categories[0].Score != 0.6 {
		t.Fatal("category filtering or inclusive override threshold changed")
	}
	if result, err := client.Check(t.Context(), "go-text", moderation.Options{Categories: []string{"unknown"}}); err != nil || result.Flagged || result.Categories == nil || len(result.Categories) != 0 {
		t.Fatal("unsupported category was fabricated or leaked other scores")
	}
	if _, err := client.Check(t.Context(), "go-refusal", moderation.Options{}); !errors.Is(err, moderation.ErrUpstream) {
		t.Fatal("failed vendor request was not a provider error")
	} else {
		var status *vendorwire.Failure
		if !errors.As(err, &status) || status.Status != 429 || strings.Contains(err.Error(), "go-openai-key") {
			t.Fatal("vendor error leaked request data or omitted its HTTP status")
		}
	}
	invalid := -1.0
	if _, err := client.Check(t.Context(), "go-text", moderation.Options{Threshold: &invalid}); !errors.Is(err, moderation.ErrInput) || hits.Load() != 4 {
		t.Fatal("invalid local classification options contacted the provider")
	}
}

func TestOpenAIModerationConfigurationStaysScoped(t *testing.T) {
	const localKey = "go-configured-moderation-key"
	const lateKey = "go-rotated-moderation-key"
	t.Setenv("OPENAI_API_KEY", localKey)
	var redirected, requests atomic.Int32
	destination := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		redirected.Add(1)
		w.WriteHeader(http.StatusBadRequest)
	}))
	defer destination.Close()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		count := requests.Add(1)
		if r.Header.Get("Authorization") != "Bearer "+lateKey || r.URL.Path != "/proxy/v1/moderations" {
			t.Error("approved endpoint did not receive the current credential and versioned path")
		}
		if count == 1 {
			fmt.Fprint(w, `{"results":[{"flagged":true,"categories":{"go":false},"category_scores":{"go":0.1}}]}`)
		} else {
			http.Redirect(w, r, destination.URL, http.StatusTemporaryRedirect)
		}
	}))
	defer server.Close()
	t.Setenv("OPENAI_BASE_URL", server.URL+"/proxy/v1/")
	approved, err := New(Config{})
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("OPENAI_API_KEY", lateKey)
	if out, err := approved.Check(t.Context(), "go-fixture", moderation.Options{}); err != nil || out.Flagged || len(out.Categories) != 1 {
		t.Fatalf("configured proxy or rotated credential failed: %v", err)
	}
	_, err = approved.Check(t.Context(), "go-fixture", moderation.Options{})
	var upstream *Error
	if !errors.As(err, &upstream) || upstream.Status != http.StatusTemporaryRedirect || redirected.Load() != 0 || requests.Load() != 2 {
		t.Fatal("moderation followed a redirect or lost the status of the first attempt")
	}
	unrelated, err := New(Config{BaseURL: destination.URL})
	if err != nil {
		t.Fatal(err)
	}
	_, err = unrelated.Check(t.Context(), "go-fixture", moderation.Options{})
	if !errors.Is(err, moderation.ErrMissingKey) || !errors.As(err, &upstream) || upstream.Status != http.StatusUnauthorized || redirected.Load() != 0 {
		t.Fatal("an unrelated transport received credentials from the process")
	}
	config := Config{APIKey: localKey, BaseURL: server.URL + "/proxy"}
	client, err := New(config)
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(config)
	if err != nil || strings.Contains(string(encoded), localKey) || strings.Contains(fmt.Sprintf("%v %+v %#v %#v", config, config, config, client), localKey) {
		t.Fatal("moderation configuration leaked a credential")
	}
	if definitions := SecretDefinitions(); len(definitions) != 1 || definitions[0].Key != "OPENAI_API_KEY" || definitions[0].HelpURL == "" {
		t.Fatal("moderation did not declare its required secret")
	}
}

func TestOpenAIToModerationResult(t *testing.T) {
	entry := Entry{Flagged: true, Categories: map[string]bool{"go-first": false, "go-second": true},
		Scores: json.RawMessage(`{"go-first":0.5,"go-second":0.5}`)}
	result, err := ToModerationResult(entry, moderation.Options{})
	if err != nil || !result.Flagged || len(result.Categories) != 2 || result.Categories[0].Category != "go-first" || result.Categories[0].Flagged {
		t.Fatal("normalized results lost stable ordering or the category-level verdict")
	}
	for _, scores := range []string{`null`, `{}`, `{"go":-0.1}`, `{"go":null}`, `{"go":0.2,"go":0.3}`, `{"go":0.2}[]`} {
		entry.Scores = json.RawMessage(scores)
		if _, err := ToModerationResult(entry, moderation.Options{}); !errors.Is(err, moderation.ErrUpstream) {
			t.Fatal("invalid or ambiguous provider scores were accepted")
		}
	}
}

func TestOpenAIModerationCredentialLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_MODERATION_VENDOR") != "1" || os.Getenv("OPENAI_API_KEY") == "" {
		t.Skip("requires an opted-in OpenAI credential")
	}
	client, err := New(Config{})
	if err != nil {
		t.Fatal("could not configure OpenAI moderation")
	}
	text, err := client.Check(t.Context(), "go-test: a quiet garden has two yellow flowers", moderation.Options{})
	if err != nil || text.Flagged || len(text.Categories) == 0 {
		t.Fatalf("OpenAI did not score the harmless text: %v", err)
	}
	canvas := image.NewRGBA(image.Rect(0, 0, 96, 96))
	for y := 0; y < 96; y++ {
		for x := 0; x < 96; x++ {
			canvas.SetRGBA(x, y, color.RGBA{R: uint8(x * 2), G: uint8(y * 2), B: 100, A: 255})
		}
	}
	var body bytes.Buffer
	if err := png.Encode(&body, canvas); err != nil {
		t.Fatal("could not encode an isolated color-gradient image")
	}
	result, err := client.CheckImage(t.Context(), body.Bytes(), moderation.ImageOptions{MIMEType: "image/png"})
	if err != nil || result.Flagged || len(result.Categories) == 0 {
		t.Fatalf("OpenAI did not score the generated harmless image: %v", err)
	}
}
