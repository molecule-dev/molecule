package stability

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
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
	type capturedRequest struct {
		Path   string
		Values map[string][]string
		Image  bool
	}
	requests := make(chan capturedRequest, 4)
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		call := calls.Add(1)
		if call > 5 {
			t.Error("unexpected additional Stability request")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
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
		requests <- capturedRequest{Path: r.URL.Path, Values: maps.Clone(r.MultipartForm.Value), Image: len(r.MultipartForm.File["image"]) > 0}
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
	t.Run("published_provider", func(t *testing.T) {
		directory := os.Getenv("MOLECULE_TEST_STABILITY_NODE_DIR")
		if directory == "" {
			t.Skip("requires the published TypeScript Stability provider")
		}
		if !filepath.IsAbs(directory) {
			t.Fatal("configure an absolute path for the Stability reference")
		}
		wire := []capturedRequest{<-requests, <-requests, <-requests, <-requests}
		requestData, err := json.Marshal(wire)
		if err != nil {
			t.Fatal("could not marshal synthetic multipart fields")
		}
		command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", publishedStabilityFixture)
		command.Dir = directory
		command.Env = []string{"PATH=" + os.Getenv("PATH"), "GO_STABILITY_REQUESTS=" + string(requestData), "GO_STABILITY_IMAGE=" + encoded}
		if err := command.Run(); err != nil {
			t.Fatal("the published Stability provider disagreed with the Go operations")
		}
	})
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

const publishedStabilityFixture = `
import assert from 'node:assert/strict';
import {createProvider} from '@molecule/api-ai-image-generation-stability';
const requests=JSON.parse(process.env.GO_STABILITY_REQUESTS);
const encoded=process.env.GO_STABILITY_IMAGE;
const image=Buffer.from(encoded,'base64');
let index=0;
globalThis.fetch=async(url, options)=>{
  const expected=requests[index++];
  assert.equal(new URL(url).pathname,expected.Path);
  assert.equal(new Headers(options.headers).get('authorization'),'Bearer go-fixture');
  assert.equal(new Headers(options.headers).get('accept'),'application/json');
  const fields={};
  for(const [key,value] of options.body){
    if(key==='image'){
      assert.equal(expected.Image,true);
      assert.deepEqual(Buffer.from(await value.arrayBuffer()),image);
    } else {
      (fields[key]??=[]).push(value);
    }
  }
  assert.equal(options.body.has('image'),expected.Image);
  assert.deepEqual(fields,expected.Values);
  if(index<=2) return Response.json({image:encoded,seed:index-1});
  return new Response(image,{headers:{'content-type':'image/png','x-seed':'8'}});
};
const provider=createProvider({apiKey:'go-fixture'});
const generated=await provider.generate({prompt:'go-square',model:'core',count:2,width:1600,height:900,
  stylePreset:'photographic',seed:0,guidanceScale:3});
assert.equal(generated.model,'core');
assert.deepEqual(generated.images.map(({seed,mimeType,base64})=>[seed,mimeType,base64]),[
  [0,'image/png',encoded],[1,'image/png',encoded]
]);
const transformed=await provider.imageToImage({prompt:'go-transform',negativePrompt:'go-background',image,strength:.4});
assert.equal(transformed.model,'sd3.5-large');
assert.deepEqual(transformed.images[0],{data:image,mimeType:'image/png',seed:8});
const upscaled=await provider.upscale({image,prompt:'go-detail',width:1200,height:900});
assert.equal(upscaled.model,'upscale-conservative');
assert.deepEqual(upscaled.images[0],transformed.images[0]);
assert.equal(index,requests.length);
`
