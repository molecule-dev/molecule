package openai

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/aiimage"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

func samplePNG(t *testing.T) []byte {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, 48, 48))
	for y := range 48 {
		for x := range 48 {
			img.SetNRGBA(x, y, color.NRGBA{B: 150, R: uint8(x * 5), A: 255})
		}
	}
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, img); err != nil {
		t.Fatal(err)
	}
	return encoded.Bytes()
}

func TestOpenAIImageGenerationAndEdits(t *testing.T) {
	picture := samplePNG(t)
	encoded := base64.StdEncoding.EncodeToString(picture)
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		call := calls.Add(1)
		if r.Method != http.MethodPost || r.Header.Get("Authorization") != "Bearer go-fixture" {
			t.Error("unexpected request method or test authorization")
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/images/generations":
			var body map[string]any
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Error("generation body is not JSON")
				w.WriteHeader(400)
				return
			}
			if call <= 2 {
				if body["model"] != "gpt-image-1" || body["size"] != "1536x1024" || body["quality"] != "low" ||
					body["output_format"] != "png" || body["response_format"] != nil || body["style"] != nil || body["n"] != float64(1) {
					t.Error("GPT image parameter normalization failed")
				}
				if call == 1 {
					w.Header().Set("Retry-After", "0")
					w.WriteHeader(http.StatusTooManyRequests)
					return
				}
				_ = json.NewEncoder(w).Encode(map[string]any{"data": []map[string]string{{"b64_json": encoded}}})
				return
			}
			if body["model"] != "dall-e-3" || body["size"] != "1024x1792" || body["output_format"] != nil ||
				body["response_format"] != "b64_json" || body["quality"] != nil {
				t.Error("DALL-E image parameter normalization failed")
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"data": []map[string]string{{"url": "https://images.example.test/go-image", "revised_prompt": "go-revised"}}})
		case "/v1/images/edits":
			if err := r.ParseMultipartForm(1 << 20); err != nil {
				t.Error("could not parse uploaded images")
				w.WriteHeader(400)
				return
			}
			defer r.MultipartForm.RemoveAll()
			if r.FormValue("model") != "gpt-image-1" || r.FormValue("prompt") != "go-edit" || r.FormValue("size") != "1024x1024" {
				t.Error("multipart fields differ from the image edit contract")
			}
			for _, name := range []string{"image", "mask"} {
				file, header, err := r.FormFile(name)
				if err != nil {
					t.Errorf("missing multipart field %s", name)
					continue
				}
				data, readErr := io.ReadAll(file)
				file.Close()
				if readErr != nil || !bytes.Equal(data, picture) || header.Header.Get("Content-Type") != "image/png" || header.Filename != name+".png" {
					t.Errorf("multipart field %s was corrupted", name)
				}
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"data": []map[string]string{{"b64_json": encoded}}})
		default:
			t.Error("unexpected image endpoint")
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	client, err := New(Config{APIKey: "go-fixture", BaseURL: server.URL + "/v1"})
	if err != nil {
		t.Fatal(err)
	}
	generated, err := client.Generate(t.Context(), aiimage.Generate{Prompt: "go-colors", Size: "1792x1024", Style: "natural", Quality: "low"})
	if err != nil || len(generated.Images) != 1 || generated.Images[0].Base64 != encoded || calls.Load() != 2 {
		t.Fatal("expected one bounded rate limit retry and an intact image")
	}
	dallE, err := client.Generate(t.Context(), aiimage.Generate{Prompt: "go-colors", Model: "dall-e-3", Size: "512x768", ResponseFormat: aiimage.Base64})
	if err != nil || dallE.Model != "dall-e-3" || len(dallE.Images) != 1 || dallE.Images[0].RevisedPrompt != "go-revised" {
		t.Fatal("expected image URL and revised prompt")
	}
	mask := aiimage.Reference{Base64: encoded}
	edited, err := client.Edit(t.Context(), aiimage.Edit{Image: aiimage.Reference{Data: picture}, Mask: &mask, Prompt: "go-edit", Size: "512x512"})
	if err != nil || len(edited.Images) != 1 || edited.Images[0].Base64 != encoded {
		t.Fatal("did not preserve the edited image")
	}
	_, err = client.Edit(t.Context(), aiimage.Edit{Image: aiimage.Reference{URL: "https://images.example.test/go-image"}, Prompt: "go-edit"})
	if !errors.Is(err, aiimage.ErrInput) || calls.Load() != 4 {
		t.Fatal("unsupported remote upload reached the provider")
	}
}

func TestOpenAIImageErrorsDoNotExposeProviderBody(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte(`{"error":{"message":"go-private-provider-body"}}`))
	}))
	defer server.Close()
	client, err := New(Config{APIKey: "go-fixture", BaseURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	_, err = client.Generate(t.Context(), aiimage.Generate{Prompt: "go-request"})
	var status *vendorwire.Failure
	if !errors.Is(err, aiimage.ErrUpstream) || !errors.As(err, &status) || status.Status != 403 || strings.Contains(err.Error(), "go-private-provider-body") {
		t.Fatal("invalid sanitized image error")
	}
}

func TestOpenAIImagesLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_AI_IMAGES") != "1" || os.Getenv("OPENAI_API_KEY") == "" {
		t.Skip("OpenAI image verification requires configured credentials and explicit opt-in")
	}
	const model = "gpt-image-2"
	client, err := New(Config{BaseURL: "https://api.openai.com", DefaultModel: model, Timeout: 150 * time.Second})
	if err != nil {
		t.Fatal("could not initialize OpenAI Images")
	}
	answer, err := client.Generate(t.Context(), aiimage.Generate{Prompt: "A single small flat blue paper square centered on a blank yellow background. No text. Simple abstract shapes.", Quality: "low", N: 1})
	if err != nil {
		var status *vendorwire.Failure
		if errors.As(err, &status) {
			t.Fatalf("OpenAI Images refused the benign fixture (HTTP %d)", status.Status)
		}
		t.Fatal("OpenAI Images generation failed")
	}
	if len(answer.Images) != 1 || answer.Model != model {
		t.Fatal("expected one generated image from the configured model")
	}
	config, format, err := image.DecodeConfig(base64.NewDecoder(base64.StdEncoding, strings.NewReader(answer.Images[0].Base64)))
	if err != nil || format != "png" || config.Width != 1024 || config.Height != 1024 {
		t.Fatal("generated response was not a 1024px PNG")
	}
}
