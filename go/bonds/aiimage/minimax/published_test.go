package minimax

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/aiimage"
	"github.com/molecule-dev/molecule/go/core/secrets"
)

func TestMiniMaxImageLateConfigurationAndPublishedWire(t *testing.T) {
	const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR+QAAAAASUVORK5CYII="
	const dataURI = "data:image/png;base64," + pixel
	const providerFile = "mm_file://go-reference-file"
	const publicURL = "https://images.example.test/go-reference"
	t.Setenv("MINIMAX_API_KEY", "")
	t.Setenv("MINIMAX_BASE_URL", "")
	t.Setenv("MINIMAX_IMAGE_MODEL", "")
	provider, err := New(Config{DisablePromptEnhanced: true})
	if err != nil {
		t.Fatal(err)
	}
	var configError *secrets.ConfigError
	if _, err := provider.Generate(t.Context(), aiimage.Generate{Prompt: "Go fixture"}); !errors.Is(err, aiimage.ErrCredentials) ||
		!errors.As(err, &configError) || configError.StatusCode() != 503 || configError.ErrorKey() != "config.notConfigured" ||
		!strings.Contains(configError.Error(), "https://platform.minimax.io/") {
		t.Fatal("the provider did not request configured credentials before dispatch")
	}
	wires := make(chan json.RawMessage, 2)
	reply := `{"data":[{"url":"https://images.example.test/go-result","revised_prompt":"Go revised fixture"}]}`
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.Header.Get("Authorization") != "Bearer go-injected-fixture" ||
			r.URL.Path != "/v1/images/edits" && r.URL.Path != "/v1/images/generations" {
			t.Error("MiniMax lost its request method, configured credential, or API path")
		}
		var body json.RawMessage
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error("MiniMax did not receive JSON")
		}
		wires <- body
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, reply)
	}))
	defer server.Close()
	t.Setenv("MINIMAX_API_KEY", "go-injected-fixture")
	overridden, err := New(Config{BaseURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := overridden.Generate(t.Context(), aiimage.Generate{Prompt: "Go fixture"}); !errors.As(err, &configError) || len(wires) != 0 {
		t.Fatal("an explicit endpoint override received ambient credentials")
	}
	t.Setenv("MINIMAX_BASE_URL", " "+server.URL+"/v1/ ")
	t.Setenv("MINIMAX_IMAGE_MODEL", HighspeedModel)
	generated, err := provider.Generate(t.Context(), aiimage.Generate{Prompt: "Go generation fixture", Size: "auto"})
	if err != nil || generated.Model != HighspeedModel || len(generated.Images) != 1 || generated.Images[0].RevisedPrompt != "Go revised fixture" {
		t.Fatal("Go generation did not apply the current endpoint, model, or image fields")
	}
	edit := aiimage.Edit{Prompt: "Go edit fixture", Size: "1024x768", Image: aiimage.Reference{URL: providerFile},
		Images: []aiimage.Reference{{URL: dataURI}, {URL: publicURL}}}
	edited, err := provider.Edit(t.Context(), edit)
	if err != nil || edited.Model != HighspeedModel || len(edited.Images) != 1 || edited.Images[0].URL != "https://images.example.test/go-result" {
		t.Fatal("Go editing did not accept the provider file and supplied public and inline images")
	}
	var sent request
	if json.Unmarshal(<-wires, &sent) != nil || sent.Model != HighspeedModel || sent.N != 1 || sent.Size != "" || !sent.Enhance {
		t.Fatal("the generation request did not preserve its late configuration")
	}
	editWire := <-wires
	if json.Unmarshal(editWire, &sent) != nil || len(sent.Images) != 3 ||
		sent.Images[0].URL != providerFile || sent.Images[1].URL != dataURI || sent.Images[2].URL != publicURL {
		t.Fatal("the edit did not preserve the order of all reference types")
	}
	for _, invalid := range []string{"mm_file://go-item/extra", "mm_file://go-item?secret=go-no", "data:image/jpeg;base64," + pixel} {
		if _, err := provider.Edit(t.Context(), aiimage.Edit{Prompt: "Go fixture", Image: aiimage.Reference{URL: invalid}}); !errors.Is(err, aiimage.ErrInput) {
			t.Fatal("an invalid file or inline image reached the API")
		}
	}
	t.Run("published_provider", func(t *testing.T) {
		directory := os.Getenv("MOLECULE_TEST_MINIMAX_IMAGES_NODE_DIR")
		if directory == "" {
			t.Skip("requires the published TypeScript MiniMax image bond")
		}
		if !filepath.IsAbs(directory) {
			t.Fatal("configure an absolute path for the vendor image reference")
		}
		result, _ := json.Marshal(edited)
		definitions, _ := json.Marshal(SecretDefinitions())
		command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", miniMaxImagesPublished)
		command.Dir = directory
		command.Env = []string{"PATH=" + os.Getenv("PATH"), "GO_MINIMAX_IMAGE_WIRE=" + string(editWire), "GO_MINIMAX_IMAGE_RESULT=" + string(result),
			"GO_MINIMAX_IMAGE_REPLY=" + reply, "GO_MINIMAX_IMAGE_DATA_URI=" + dataURI, "GO_MINIMAX_IMAGE_SECRETS=" + string(definitions),
			"GO_MINIMAX_IMAGE_MISSING=" + configError.Error()}
		if err := command.Run(); err != nil {
			t.Fatal("the published provider disagreed with the Go image wire or result")
		}
	})
}

const miniMaxImagesPublished = `
import assert from 'node:assert/strict';
import {createProvider,aiImageGenerationMinimaxSecretDefinitions} from '@molecule/api-ai-image-generation-minimax';
const provider=createProvider({disablePromptEnhanced:true});
assert.deepEqual(aiImageGenerationMinimaxSecretDefinitions, JSON.parse(process.env.GO_MINIMAX_IMAGE_SECRETS));
await assert.rejects(provider.generate({prompt:'Go fixture'}), error =>
  error.statusCode === 503 && error.errorKey === 'config.notConfigured' && error.message === process.env.GO_MINIMAX_IMAGE_MISSING);
Object.assign(process.env,{MINIMAX_API_KEY:'go-injected-fixture',MINIMAX_BASE_URL:' https://api.minimax.io/v1/ ',MINIMAX_IMAGE_MODEL:'MiniMax-H3-Image-Highspeed'});
let calls=0;
globalThis.fetch=async(url,options)=>{
  calls++;
  assert.equal(String(url),'https://api.minimax.io/v1/images/edits');
  assert.equal(options.method,'POST');
  assert.equal(new Headers(options.headers).get('Authorization'),'Bearer go-injected-fixture');
  assert.deepEqual(JSON.parse(options.body),JSON.parse(process.env.GO_MINIMAX_IMAGE_WIRE));
  return Response.json(JSON.parse(process.env.GO_MINIMAX_IMAGE_REPLY));
};
const result=await provider.edit({prompt:'Go edit fixture',size:'1024x768',image:'mm_file://go-reference-file',
  images:[process.env.GO_MINIMAX_IMAGE_DATA_URI,'https://images.example.test/go-reference']});
assert.deepEqual(result,JSON.parse(process.env.GO_MINIMAX_IMAGE_RESULT));
assert.equal(calls,1);
`

func TestMiniMaxImageEditLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_AI_IMAGES") != "1" || os.Getenv("MINIMAX_API_KEY") == "" {
		t.Skip("MiniMax image editing requires configured credentials and explicit opt-in")
	}
	provider, err := New(Config{BaseURL: "https://api.minimax.io", DefaultModel: HighspeedModel, Timeout: 150 * time.Second})
	if err != nil {
		t.Fatal("could not initialize MiniMax image editing")
	}
	canvas := image.NewRGBA(image.Rect(0, 0, 512, 512))
	draw.Draw(canvas, canvas.Bounds(), image.NewUniform(color.RGBA{R: 32, G: 148, B: 220, A: 255}), image.Point{}, draw.Src)
	var reference bytes.Buffer
	if err := png.Encode(&reference, canvas); err != nil {
		t.Fatal("could not encode the synthetic reference fixture")
	}
	result, err := provider.Edit(t.Context(), aiimage.Edit{Prompt: "Change this solid blue square to solid yellow. No text.",
		Image: aiimage.Reference{Data: reference.Bytes()}, ResponseFormat: aiimage.Base64, N: 1})
	if err != nil {
		var failure *Failure
		if errors.As(err, &failure) {
			t.Fatalf("MiniMax image editing returned HTTP %d (%s)", failure.Status, failure.Code)
		}
		t.Fatalf("MiniMax image editing did not complete (%T)", err)
	}
	if len(result.Images) != 1 || result.Model != HighspeedModel {
		t.Fatal("MiniMax did not return one image from the selected edit model")
	}
	config, _, err := image.DecodeConfig(base64.NewDecoder(base64.StdEncoding, strings.NewReader(result.Images[0].Base64)))
	if err != nil || config.Width < 1 || config.Height < 1 {
		t.Fatal("the native edit response did not contain a usable image")
	}
}
