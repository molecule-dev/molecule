package imagecompositor_test

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"image/color"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/image/sharp"
	bondimage "github.com/molecule-dev/molecule/go/core/image"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/utilities/imagecompositor"
)

func reference[T any](value T) *T { return &value }

type fixtureRaster struct{ imagecompositor.NativeRaster }

func (fixtureRaster) Decode(context.Context, []byte) (imagecompositor.RawImage, error) {
	return imagecompositor.RawImage{Width: 1, Height: 1, Data: []byte{234, 159, 12, 105}}, nil
}

func TestCompositingMatchesTypeScriptPixels(t *testing.T) {
	document := imagecompositor.Document{
		Width: 4, Height: 3, Background: "#29486a80",
		Layers: []imagecompositor.Layer{
			{
				Kind: "fill", Position: imagecompositor.Position{X: -0.5, Y: 0.6, Width: reference(3), Height: reference(2)},
				Color: "rgb(100% 25% 0% / 60%)", Opacity: reference(0.57), BlendMode: imagecompositor.Multiply,
				Mask: &imagecompositor.Mask{Width: 2, Height: 1, Data: []byte{255, 80}},
			},
			{
				Kind: "gradient", Position: imagecompositor.Position{Width: reference(4), Height: reference(1)},
				Gradient: &imagecompositor.Gradient{Type: "linear", X1: 1, Stops: []imagecompositor.GradientStop{
					{Offset: 1, Color: "#00ff00c8"}, {Offset: 0, Color: "#f0f"}, {Offset: 0.5, Color: "#203080a0"},
				}}, BlendMode: imagecompositor.Screen,
			},
			{
				Kind: "gradient", Position: imagecompositor.Position{X: 2, Y: 1, Width: reference(2), Height: reference(2)},
				Gradient: &imagecompositor.Gradient{Type: "radial", CX: 0.5, CY: 0.5, R: 0.5, Stops: []imagecompositor.GradientStop{
					{Offset: 0, Color: "#0006"}, {Offset: 1, Color: "#fff9"},
				}}, Opacity: reference(0.66), BlendMode: imagecompositor.Overlay,
			},
			{Kind: "image", Position: imagecompositor.Position{X: 3, Y: 2}, Source: []byte{1}},
		},
	}
	// Expected bytes come from compositing this document with the TypeScript reference.
	const expected = "ff48ffff9657cfe83e62a4d034a289da292d34ab292d34ab3f6085bb4071a6b2292d34ab292d34ab3f6085bb866724c8"
	result, err := imagecompositor.CompositeRGBA(t.Context(), document, fixtureRaster{})
	if err != nil || result.Width != 4 || result.Height != 3 || hex.EncodeToString(result.Data) != expected {
		t.Fatalf("RGBA = %x, %v", result.Data, err)
	}
	parsed, ok := imagecompositor.ParseCSSColor("#0A7C")
	if !ok || parsed != (color.NRGBA{G: 170, B: 119, A: 204}) {
		t.Fatalf("RGBA shorthand = %+v, %t", parsed, ok)
	}
	if _, ok := imagecompositor.ParseCSSColor("rgb(1, invalid, 2)"); ok {
		t.Fatal("invalid channel was accepted")
	}
}

type boundRaster struct {
	bondimage.Provider
	imagecompositor.NativeRaster
}

func TestCompositeHTTPBufferContract(t *testing.T) {
	ctx := t.Context()
	codec := imagecompositor.NativeRaster{}
	raw := imagecompositor.RawImage{Width: 1, Height: 1, Data: []byte{0, 255, 0, 255}}
	encoded, err := codec.Encode(ctx, raw, imagecompositor.PNG, 0)
	if err != nil {
		t.Fatal(err)
	}
	buffer := func(value []byte) map[string]any {
		integers := make([]int, len(value))
		for index, channel := range value {
			integers[index] = int(channel)
		}
		return map[string]any{"type": "Buffer", "data": integers}
	}
	document := map[string]any{"width": 2, "height": 1, "layers": []any{
		map[string]any{"kind": "fill", "color": "#f00", "position": map[string]int{"x": 0, "y": 0, "width": 2, "height": 1}},
		map[string]any{"kind": "image", "src": buffer(encoded), "position": map[string]int{"x": 1, "y": 0}},
	}}
	body, err := json.Marshal(map[string]any{"document": document, "options": map[string]any{"resize": map[string]int{"width": 4}}})
	if err != nil {
		t.Fatal(err)
	}
	registry := new(bond.Registry)
	if err := bondimage.SetProvider(registry, boundRaster{NativeRaster: codec}); err != nil {
		t.Fatal(err)
	}
	server := imagecompositor.CreateImageCompositeHandler(imagecompositor.HandlerOptions{Registry: registry})
	response := httptest.NewRecorder()
	server.ServeHTTP(response, httptest.NewRequestWithContext(ctx, http.MethodPost, "/image/composite", bytes.NewReader(body)))
	if response.Code != http.StatusOK || response.Header().Get("Content-Type") != "image/png" ||
		response.Header().Get("Content-Disposition") != `attachment; filename="composite.png"` ||
		response.Header().Get("Content-Length") != strconv.Itoa(response.Body.Len()) {
		t.Fatalf("response status and headers = %d, %v", response.Code, response.Header())
	}
	flat, err := codec.Decode(ctx, response.Body.Bytes())
	if err != nil || flat.Width != 4 || flat.Height != 1 || !bytes.Equal(flat.Data, []byte{255, 0, 0, 255, 255, 0, 0, 255, 0, 255, 0, 255, 0, 255, 0, 255}) {
		t.Fatalf("HTTP raster = %+v, %v", flat, err)
	}
	for _, test := range []struct{ body, error string }{
		{`[]`, "Request body must be a JSON object"},
		{`{}`, "Request body must contain `doc`"},
		{`{"doc":{"width":1,"height":1}}`, "doc.layers must be an array"},
		{`{"doc":{"width":1,"height":1,"layers":[]},"options":{"format":"avif"}}`, "options.format must be one of"},
		{`{"doc":{"width":1,"height":1,"layers":[{"kind":"image","position":{"x":0,"y":0},"src":{"type":"Buffer","data":[null]}}]}}`, "doc.layers contains a malformed layer"},
	} {
		response := httptest.NewRecorder()
		server.ServeHTTP(response, httptest.NewRequestWithContext(ctx, http.MethodPost, "/image/composite", strings.NewReader(test.body)))
		if response.Code != http.StatusBadRequest || !strings.Contains(response.Body.String(), test.error) {
			t.Fatalf("invalid response = %d, %s", response.Code, response.Body)
		}
	}
	validationError := imagecompositor.CreateImageCompositeHandler(imagecompositor.HandlerOptions{
		Raster: codec, Validate: func(context.Context, imagecompositor.Document, imagecompositor.Options) error {
			return errors.New("document refused")
		},
	})
	response = httptest.NewRecorder()
	validationError.ServeHTTP(response, httptest.NewRequestWithContext(ctx, http.MethodPost, "/image/composite", bytes.NewReader(body)))
	if response.Code != http.StatusBadRequest || !strings.Contains(response.Body.String(), "document refused") {
		t.Fatalf("validator response = %d, %s", response.Code, response.Body)
	}
}

func TestCompositeRejectsMalformedMasksAndResourceLimits(t *testing.T) {
	ctx := t.Context()
	tooLarge := imagecompositor.Document{Width: 8192, Height: 8192}
	if _, err := imagecompositor.CompositeRGBA(ctx, tooLarge, nil); !errors.Is(err, imagecompositor.ErrInvalid) {
		t.Fatalf("huge image = %v", err)
	}
	invalidMask := imagecompositor.Document{Width: 2, Height: 2, Layers: []imagecompositor.Layer{{
		Kind: "image", Source: []byte{1}, Mask: &imagecompositor.Mask{Width: 2, Height: 2, Data: []byte{1}},
	}}}
	if _, err := imagecompositor.CompositeRGBA(ctx, invalidMask, fixtureRaster{}); !errors.Is(err, imagecompositor.ErrInvalid) {
		t.Fatalf("bad mask = %v", err)
	}
	if _, err := imagecompositor.CompositeImage(ctx, imagecompositor.Document{Width: 1, Height: 1}, imagecompositor.Options{}, nil, nil); !errors.Is(err, bondimage.ErrUnbonded) {
		t.Fatalf("missing registered image bond = %v", err)
	}
	native := imagecompositor.NativeRaster{}
	raw := imagecompositor.RawImage{Width: 1, Height: 1, Data: []byte{255, 0, 0, 255}}
	if _, err := native.Encode(ctx, raw, imagecompositor.WebP, 80); !errors.Is(err, bondimage.ErrUnsupported) {
		t.Fatalf("missing WebP bond = %v", err)
	}
	encoded, err := native.Encode(ctx, raw, imagecompositor.JPEG, 85)
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := native.Decode(ctx, encoded)
	if err != nil || decoded.Width != 1 || decoded.Height != 1 || decoded.Data[0] < 240 || decoded.Data[3] != 255 {
		t.Fatalf("JPEG roundtrip = %+v, %v", decoded, err)
	}
}

func TestColorAndRasterCapabilityContract(t *testing.T) {
	for _, test := range []struct {
		input string
		want  color.NRGBA
		ok    bool
	}{
		{"\uFEFF black\uFEFF", color.NRGBA{A: 255}, true},
		{"rgb(2.5px 25% .5e2 / 0.5)", color.NRGBA{R: 3, G: 64, B: 50, A: 128}, true},
		{"rgba(300 -20 1 / 1.8)", color.NRGBA{R: 255, B: 1, A: 255}, true},
		{"rgb(1 2) 3)", color.NRGBA{}, false},
	} {
		got, ok := imagecompositor.ParseCSSColor(test.input)
		if got != test.want || ok != test.ok {
			t.Errorf("color %q = %v, %t, want %v, %t", test.input, got, ok, test.want, test.ok)
		}
	}
	if imagecompositor.Clamp(-4, -1, 2) != -1 || imagecompositor.Clamp(4, -1, 2) != 2 || imagecompositor.Clamp(1, -1, 2) != 1 {
		t.Fatal("clamp did not preserve inclusive bounds")
	}
	var absent *sharp.Provider
	if imagecompositor.IsRasterCodec(absent) || imagecompositor.IsRasterCodec(struct{}{}) || !imagecompositor.IsRasterCodec(imagecompositor.NativeRaster{}) {
		t.Fatal("raster capability accepted an unusable provider or rejected a usable one")
	}
	if _, err := imagecompositor.CompositeImage(t.Context(), imagecompositor.Document{Width: 1, Height: 1}, imagecompositor.Options{}, nil, absent); !errors.Is(err, imagecompositor.ErrMissingRasterCodec) {
		t.Fatal("a missing injected raster provider reached the compositor")
	}
}

func TestCompositeLiveBondedFormats(t *testing.T) {
	if _, err := exec.LookPath("magick"); err != nil {
		if os.Getenv("MOLECULE_TEST_IMAGE_TOOLS") != "" {
			t.Fatal("live compositor verification requires ImageMagick")
		}
		t.Skip("ImageMagick is needed for this live raster test")
	}
	ctx := t.Context()
	registry := new(bond.Registry)
	provider, err := sharp.New(sharp.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := bondimage.SetProvider(registry, provider); err != nil {
		t.Fatal(err)
	}
	codec, err := imagecompositor.GetRasterCodec(registry)
	if err != nil || codec != provider {
		t.Fatal("the compositor could not resolve the wired raster capability")
	}
	input := imagecompositor.RawImage{Width: 1, Height: 1, Data: []byte{100, 150, 200, 128}}
	png, err := codec.Encode(ctx, input, imagecompositor.PNG, 90)
	if err != nil {
		t.Fatal(err)
	}
	roundTrip, err := codec.Decode(ctx, png)
	if err != nil || !bytes.Equal(roundTrip.Data, input.Data) {
		t.Fatal("decoding lossless PNG changed straight-alpha pixels")
	}
	server := httptest.NewServer(imagecompositor.CreateImageCompositeHandler(imagecompositor.HandlerOptions{Registry: registry}))
	t.Cleanup(server.Close)
	data := make([]int, len(png))
	for i, value := range png {
		data[i] = int(value)
	}
	source := map[string]any{"type": "Buffer", "data": data}
	for _, format := range []imagecompositor.Format{imagecompositor.PNG, imagecompositor.JPEG, imagecompositor.WebP} {
		t.Run(string(format), func(t *testing.T) {
			payload := map[string]any{
				"doc": map[string]any{"width": 2, "height": 2, "background": "white", "layers": []any{
					map[string]any{"kind": "image", "src": source, "position": map[string]int{"x": 0, "y": 0, "width": 2, "height": 2}},
				}},
				"options": map[string]any{"format": format, "quality": 94, "resize": map[string]int{"width": 3, "height": 2}},
			}
			body, err := json.Marshal(payload)
			if err != nil {
				t.Fatal(err)
			}
			request, err := http.NewRequestWithContext(t.Context(), http.MethodPost, server.URL+"/image/composite", bytes.NewReader(body))
			if err != nil {
				t.Fatal(err)
			}
			request.Header.Set("Content-Type", "application/json")
			response, err := server.Client().Do(request)
			if err != nil {
				t.Fatal(err)
			}
			defer response.Body.Close()
			if response.StatusCode != http.StatusOK || response.Header.Get("Content-Type") != imagecompositor.ContentTypeForFormat(format) {
				t.Fatal("the bonded codec did not return the requested image format")
			}
			encoded, err := io.ReadAll(io.LimitReader(response.Body, 64<<10))
			if err != nil {
				t.Fatal(err)
			}
			image, err := codec.Decode(t.Context(), encoded)
			if err != nil || image.Width != 3 || image.Height != 2 || image.Data[3] != 255 {
				t.Fatal("the rendered output did not preserve the requested dimensions and alpha")
			}
		})
	}
}
