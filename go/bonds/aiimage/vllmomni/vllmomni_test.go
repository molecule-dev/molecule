package vllmomni

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/core/aiimage"
	"github.com/molecule-dev/molecule/go/core/secrets"
)

func TestVLLMOmniImageModelsAndOperations(t *testing.T) {
	const payload = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR+QAAAAASUVORK5CYII="
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		call := requests.Add(1)
		if r.Method != http.MethodPost || r.Header.Get("Authorization") != "Bearer go-fixture" {
			t.Error("unexpected request method or test credentials")
		}
		switch r.URL.Path {
		case "/v1/images/generations":
			var form map[string]any
			if err := json.NewDecoder(r.Body).Decode(&form); err != nil {
				t.Error("invalid generation payload")
				w.WriteHeader(400)
				return
			}
			if form["response_format"] != "b64_json" || form["quality"] != nil || form["style"] != nil {
				t.Error("incompatible generation options were forwarded")
			}
			if call == 1 {
				if form["model"] != MiniMaxH3Image || form["size"] != MiniMaxH3Default ||
					form["num_inference_steps"] != nil || form["true_cfg_scale"] != nil || form["negative_prompt"] != nil {
					t.Error("MiniMax generation did not apply native defaults and control restrictions")
				}
			} else if form["model"] != QwenImage21 || form["size"] != "2752x1536" || form["true_cfg_scale"] != 1.5 ||
				form["seed"] != float64(0) || form["num_inference_steps"] != float64(40) || form["negative_prompt"] != "go-negative" {
				t.Error("Qwen generation did not preserve diffusion controls and native dimensions")
			}
		case "/v1/images/edits":
			if err := r.ParseMultipartForm(1 << 20); err != nil {
				t.Error("could not parse vLLM-Omni Images multipart payload")
				w.WriteHeader(400)
				return
			}
			defer r.MultipartForm.RemoveAll()
			if r.PostFormValue("response_format") != "b64_json" || r.PostFormValue("strength") != "" {
				t.Error("unexpected multipart fields")
			}
			switch call {
			case 3:
				references, masks := r.MultipartForm.File["image"], r.MultipartForm.File["mask_image"]
				if len(references) != 2 || len(masks) != 1 || references[0].Filename != "image-0.png" ||
					references[1].Filename != "image-1.png" || masks[0].Filename != "mask.png" || r.PostFormValue("size") != "auto" || r.PostFormValue("n") != "" {
					t.Error("Qwen edit did not preserve ordered image and mask fields")
					w.WriteHeader(400)
					return
				}
				file, err := references[1].Open()
				if err != nil {
					t.Error("cannot read repeated image")
					w.WriteHeader(400)
					return
				}
				b, err := io.ReadAll(file)
				file.Close()
				if err != nil || base64.StdEncoding.EncodeToString(b) != payload || references[1].Header.Get("Content-Type") != "image/png" {
					t.Error("repeated image was corrupted")
				}
			case 4:
				if len(r.MultipartForm.File["image"]) != 1 || r.MultipartForm.File["image"][0].Filename != "image.png" || r.PostFormValue("size") != "1536x2752" ||
					r.PostFormValue("guidance_scale") != "1.5" || r.PostFormValue("true_cfg_scale") != "" ||
					r.PostFormValue("output_format") != "jpeg" || r.PostFormValue("num_inference_steps") != "40" {
					t.Error("transform controls were sent using the wrong vLLM-Omni fields")
				}
			case 5:
				if r.PostFormValue("model") != QwenImage21 || len(r.MultipartForm.File["image"]) != QwenEditLimit {
					t.Error("Qwen's maximum supported references were lost")
				}
			case 6:
				if r.PostFormValue("model") != MiniMaxH3Image || r.PostFormValue("size") != MiniMaxH3Default ||
					len(r.MultipartForm.File["image"]) != MiniMaxEditLimit || len(r.MultipartForm.File["mask_image"]) != 0 {
					t.Error("MiniMax's maximum supported references were lost")
				}
			}
		default:
			t.Error("unexpected vLLM-Omni Images path")
			w.WriteHeader(404)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"data": []map[string]string{{"b64_json": payload, "revised_prompt": "go-revised"}}})
	}))
	defer server.Close()
	client := New(Config{APIKey: "go-fixture", BaseURL: server.URL + "/v1/"})
	sampling, seed, guidance := float64(MiniMaxH3CFG), int64(0), float64(1.5)
	basic, err := client.GenerateImage(t.Context(), aiimage.GenerateDetailed{Model: MiniMaxH3Image, Prompt: "go-square",
		GuidanceScale: &sampling, Steps: MiniMaxH3Steps})
	if err != nil || basic.Model != MiniMaxH3Image || len(basic.Images) != 1 || basic.Images[0].MIMEType != "image/png" {
		t.Fatal("MiniMax H3 did not produce a normalized PNG")
	}
	ref := aiimage.Reference{Base64: payload}
	dataURI := aiimage.Reference{Base64: "data:image/png;base64," + payload}
	sized, err := client.GenerateImage(t.Context(), aiimage.GenerateDetailed{Model: QwenImage21, Prompt: "go-square",
		GuidanceScale: &guidance, Steps: 40, Seed: &seed, NegativePrompt: "go-negative", AspectRatio: "16:9"})
	if err != nil || len(sized.Images) != 1 || sized.Images[0].Seed == nil || *sized.Images[0].Seed != 0 ||
		sized.Images[0].Base64 != payload || sized.Images[0].RevisedPrompt != "go-revised" {
		t.Fatal("Qwen generation lost the data or generation metadata")
	}
	_, err = client.Edit(t.Context(), aiimage.Edit{Model: QwenImage21, Prompt: "go-edit", Size: "auto", Image: ref, Images: []aiimage.Reference{dataURI}, Mask: &ref})
	if err != nil {
		t.Fatal("Qwen multipart edit failed")
	}
	strength := 0.6
	out, err := client.ImageToImage(t.Context(), aiimage.Transform{Image: ref, Strength: &strength,
		GenerateDetailed: aiimage.GenerateDetailed{Model: QwenImage21, Prompt: "go-transform", Width: 900, Height: 1600,
			Steps: 40, GuidanceScale: &guidance, OutputFormat: aiimage.JPEG}})
	if err != nil || len(out.Images) != 1 || out.Images[0].MIMEType != "image/jpeg" {
		t.Fatal("Qwen transform did not echo the requested format")
	}
	_, err = client.Edit(t.Context(), aiimage.Edit{Model: MiniMaxH3Image, Prompt: "go-mask", Image: ref, Mask: &ref})
	if !errors.Is(err, aiimage.ErrInput) {
		t.Fatal("H3 does not support a mask")
	}
	_, err = client.Edit(t.Context(), aiimage.Edit{Model: QwenImage21, Prompt: "go-many", Image: ref, Images: make([]aiimage.Reference, QwenEditLimit)})
	if !errors.Is(err, aiimage.ErrInput) {
		t.Fatal("Qwen did not reject too many references")
	}
	_, err = client.GenerateImage(t.Context(), aiimage.GenerateDetailed{Model: MiniMaxH3Image, Prompt: "go-invalid", Steps: 7})
	if !errors.Is(err, aiimage.ErrInput) || requests.Load() != 4 {
		t.Fatal("unsupported H3 diffusion configuration reached the server")
	}
	for _, model := range []struct {
		name  string
		limit int
	}{{QwenImage21, QwenEditLimit}, {MiniMaxH3Image, MiniMaxEditLimit}} {
		additional := make([]aiimage.Reference, model.limit-1)
		for i := range additional {
			additional[i] = ref
		}
		if _, err := client.Edit(t.Context(), aiimage.Edit{Model: model.name, Prompt: "go-references", Image: ref, Images: additional}); err != nil {
			t.Fatal("the provider did not accept the model's full reference set")
		}
	}
}

func TestVLLMOmniLateConfigurationAndSanitizedFailure(t *testing.T) {
	t.Setenv("VLLM_OMNI_BASE_URL", "")
	t.Setenv("VLLM_OMNI_API_KEY", "")
	client := Default()
	_, err := client.Generate(t.Context(), aiimage.Generate{Prompt: "go-square"})
	var config *secrets.ConfigError
	if !errors.As(err, &config) || config.ErrorKey() != "config.notConfigured" || config.StatusCode() != 503 {
		t.Fatal("missing vLLM-Omni endpoint did not return the tagged configuration error")
	}
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Header.Get("Authorization") != "" {
			t.Error("sent a bearer header without a key")
		}
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte(`{"error":{"code":"engine_not_ready","message":"go-private-provider-body"}}`))
	}))
	defer server.Close()
	t.Setenv("VLLM_OMNI_BASE_URL", server.URL+"/v1")
	_, err = client.Generate(t.Context(), aiimage.Generate{Prompt: TransparentPrompt(" go-square. ")})
	var failure *Failure
	if !errors.As(err, &failure) || !errors.Is(err, aiimage.ErrUpstream) || failure.Status != 503 || failure.Code != "engine_not_ready" ||
		strings.Contains(err.Error(), "go-private-provider-body") || calls.Load() != 1 {
		t.Fatal("late configuration, refusal classification or retry policy failed")
	}
	if NativeSize(MiniMaxH3Image, "1920x1080") != "5472x3072" || NativeSize(QwenImage21, "512x512") != "2048x2048" ||
		NativeSize("go-custom", "512x512") != "512x512" || NativeSize(MiniMaxH3Image, "auto") != "auto" ||
		TransparentPrompt(" go-square. ") != "This is an RGBA image with transparency. go-square. The image has alpha channel and the background is transparent." {
		t.Fatal("native size and transparency helpers differ from the documented API")
	}
}

func TestVLLMOmniPublicConfiguration(t *testing.T) {
	config := Config{APIKey: "go-synthetic-key", BaseURL: "https://go-private.example.test"}
	encoded, err := json.Marshal(config)
	if err != nil {
		t.Fatal(err)
	}
	for _, rendered := range []string{string(encoded), fmt.Sprintf("%+v %#v", config, config), fmt.Sprintf("%+v %#v", New(config), New(config))} {
		if strings.Contains(rendered, config.APIKey) || strings.Contains(rendered, config.BaseURL) {
			t.Fatal("provider configuration exposed private settings")
		}
	}
	defs := SecretDefinitions()
	if len(defs) != 3 || defs[0].Key != "VLLM_OMNI_BASE_URL" || defs[0].Required == nil || !*defs[0].Required ||
		defs[1].Key != "VLLM_OMNI_API_KEY" || defs[1].Required == nil || *defs[1].Required || defs[2].Key != "VLLM_OMNI_MODEL" || defs[2].Example != QwenImage21 {
		t.Fatal("vLLM-Omni secret declarations differ from the public options")
	}
	qwen := QwenNativeSizes()
	qwen["1:1"] = "go-mutated"
	if len(qwen) != 7 || len(MiniMaxNativeSizes()) != 8 || QwenNativeSizes()["1:1"] != "2048x2048" ||
		!IsQwenImage21("go-owner/QWEN-IMAGE-2.1") || !IsMiniMaxH3Image("go-owner/MINIMAX-H3-IMAGE-Highspeed") ||
		NearestQwenImage21Size("\ufeff1024x1024") != "2048x2048" || NearestMiniMaxH3ImageSize("1920x1080") != "5472x3072" {
		t.Fatal("model helpers differ from the native aspect-ratio grids")
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte(`{"error":{"code":"go-synthetic-key"}}`))
	}))
	defer server.Close()
	config.BaseURL = server.URL
	_, err = New(config).Generate(t.Context(), aiimage.Generate{Prompt: "go-private"})
	var failure *Failure
	if !errors.As(err, &failure) || failure.Code != "" || strings.Contains(err.Error(), config.APIKey) {
		t.Fatal("vendor error exposed the configured key")
	}
}
