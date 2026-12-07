package stability

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/core/aiimage"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

func TestStabilityImageOperationsFollowMultipartContract(t *testing.T) {
	const encoded = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR+QAAAAASUVORK5CYII="
	picture, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		t.Fatal(err)
	}
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		call := calls.Add(1)
		if r.Method != http.MethodPost || r.Header.Get("Authorization") != "Bearer go-fixture" || r.Header.Get("Accept") != "application/json" {
			t.Error("authorization or accept header differs from the Stability contract")
		}
		if err := r.ParseMultipartForm(1 << 20); err != nil {
			t.Error("invalid multipart body")
			w.WriteHeader(400)
			return
		}
		defer r.MultipartForm.RemoveAll()
		assert := func(fields map[string]string) {
			for name, want := range fields {
				if r.PostFormValue(name) != want {
					t.Errorf("unexpected form field %s", name)
				}
			}
		}
		if call == 1 {
			w.Header().Set("Retry-After", "0")
			w.WriteHeader(http.StatusTooManyRequests)
			return
		}
		switch r.URL.Path {
		case imagePath + "/generate/core":
			seed := "0"
			if call == 3 {
				seed = "1"
			}
			assert(map[string]string{"prompt": "go-square", "aspect_ratio": "16:9", "output_format": "png", "model": "", "width": "", "height": "",
				"seed": seed, "style_preset": "photographic", "cfg_scale": "3"})
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"image": encoded, "seed": call - 2})
		case imagePath + "/generate/sd3", imagePath + "/upscale/conservative":
			if call == 4 {
				assert(map[string]string{"mode": "image-to-image", "model": "sd3.5-large", "strength": "0.4", "negative_prompt": "go-background"})
			} else {
				assert(map[string]string{"prompt": "go-detail", "width": "1200", "height": "900", "mode": ""})
			}
			file, header, err := r.FormFile("image")
			if err != nil {
				t.Error("missing source image")
				w.WriteHeader(400)
				return
			}
			data, err := io.ReadAll(file)
			file.Close()
			if err != nil || !bytes.Equal(data, picture) || header.Header.Get("Content-Type") != "image/png" {
				t.Error("source image was corrupted")
			}
			w.Header().Set("Content-Type", "image/png")
			w.Header().Set("X-Seed", "8")
			_, _ = w.Write(picture)
		default:
			t.Error("unexpected Stability path")
			w.WriteHeader(404)
		}
	}))
	defer server.Close()
	client, err := New(Config{APIKey: "go-fixture", BaseURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	seed, guidance := int64(0), float64(3)
	generated, err := client.GenerateImage(t.Context(), aiimage.GenerateDetailed{Prompt: "go-square", Model: "core", Count: 2, Width: 1600, Height: 900,
		StylePreset: "photographic", Seed: &seed, GuidanceScale: &guidance})
	if err != nil || len(generated.Images) != 2 || generated.Images[0].Seed == nil || *generated.Images[0].Seed != 0 ||
		generated.Images[1].Seed == nil || *generated.Images[1].Seed != 1 || generated.Images[0].Base64 != encoded {
		t.Fatal("expected ordered results and reproducible seeds across a rate limit")
	}
	ref := aiimage.Reference{Data: picture}
	strength := 0.4
	transformed, err := client.ImageToImage(t.Context(), aiimage.Transform{GenerateDetailed: aiimage.GenerateDetailed{Prompt: "go-transform", NegativePrompt: "go-background"},
		Image: ref, Strength: &strength})
	if err != nil || len(transformed.Images) != 1 || !bytes.Equal(transformed.Images[0].Data, picture) ||
		transformed.Images[0].MIMEType != "image/png" || transformed.Images[0].Seed == nil || *transformed.Images[0].Seed != 8 {
		t.Fatal("binary transform did not preserve data, MIME and seed")
	}
	upscaled, err := client.Upscale(t.Context(), aiimage.Upscale{Image: ref, Prompt: "go-detail", Width: 1200, Height: 900})
	if err != nil || upscaled.Model != "upscale-conservative" || len(upscaled.Images) != 1 || !bytes.Equal(upscaled.Images[0].Data, picture) {
		t.Fatal("upscale result did not preserve the image")
	}
	_, err = client.Generate(t.Context(), aiimage.Generate{Prompt: "go-invalid", Model: "go-unknown"})
	if !errors.Is(err, aiimage.ErrInput) || calls.Load() != 5 {
		t.Fatal("unsupported model reached the vendor")
	}
}

func TestStabilityRejectsMalformedAndRefusedImages(t *testing.T) {
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if calls.Add(1) == 1 {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"image":"aGVsbG8="}`))
			return
		}
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte(`{"message":"go-private-provider-body"}`))
	}))
	defer server.Close()
	client, err := New(Config{APIKey: "go-fixture", BaseURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	_, err = client.Generate(t.Context(), aiimage.Generate{Prompt: "go-square"})
	if !errors.Is(err, aiimage.ErrNoImages) {
		t.Fatal("invalid image accepted")
	}
	_, err = client.Generate(t.Context(), aiimage.Generate{Prompt: "go-square"})
	var failure *vendorwire.Failure
	if !errors.Is(err, aiimage.ErrUpstream) || !errors.As(err, &failure) || failure.Status != 403 ||
		strings.Contains(err.Error(), "go-private-provider-body") || calls.Load() != 2 {
		t.Fatal("refusal exposed an upstream message or was retried")
	}
}
