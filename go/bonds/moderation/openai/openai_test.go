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
