package molecule_test

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/png"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/screenshots/molecule"
	"github.com/molecule-dev/molecule/go/core/screenshots"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestHostedScreenshotWireBudgetAndMetadata(t *testing.T) {
	ctx := t.Context()
	fixture := image.NewNRGBA(image.Rect(0, 0, 24, 18))
	fixture.SetNRGBA(0, 0, color.NRGBA{R: 255, A: 255})
	var imageBuffer bytes.Buffer
	if err := png.Encode(&imageBuffer, fixture); err != nil {
		t.Fatal(err)
	}
	encoded := base64.StdEncoding.EncodeToString(imageBuffer.Bytes())
	var total atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		total.Add(1)
		if r.Method != http.MethodPost || r.URL.Path != "/api/v1/services/screenshots/capture" || r.Header.Get("Authorization") != "Bearer go-screenshot-fixture" {
			t.Error("hosted screenshot did not send the expected method, route or authentication")
		}
		var body struct {
			screenshots.Source
			Options *screenshots.Options
		}
		if json.NewDecoder(r.Body).Decode(&body) != nil {
			t.Error("invalid hosted screenshot request body")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if body.URL == "https://example.test/go-rate-limit" {
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = w.Write([]byte(`{"errorKey":"hostedServices.error.rateLimited"}`))
			return
		}
		width := 24
		if body.HTML == "<p>go-wrong-meta</p>" {
			width = 25
		} else if body.HTML != "<p>go-screenshot</p>" || body.Options == nil || body.Options.Width != 24 || body.Options.Height != 18 || body.Options.DelayMS != 25 {
			t.Error("hosted screenshot payload did not preserve caller options")
		}
		_ = json.NewEncoder(w).Encode(molecule.Result{Data: encoded, MIMEType: "image/png", Width: width, Height: 18, Bytes: imageBuffer.Len()})
	}))
	defer server.Close()
	provider, err := molecule.New(molecule.Config{APIKey: "go-screenshot-fixture", ServicesURL: server.URL + "/api/v1/services"})
	if err != nil {
		t.Fatal(err)
	}
	registry := new(bond.Registry)
	if screenshots.HasProvider(registry) {
		t.Fatal("screenshot provider unexpectedly available in an empty registry")
	}
	if _, err := screenshots.Capture(ctx, registry, screenshots.Source{}, nil); !errors.Is(err, screenshots.ErrUnbonded) {
		t.Fatalf("missing screenshot provider = %v", err)
	}
	if err := screenshots.SetProvider(registry, provider); err != nil || !screenshots.HasProvider(registry) {
		t.Fatalf("bond screenshot provider = %v", err)
	}
	options := &screenshots.Options{Width: 24, Height: 18, DelayMS: 25}
	image, err := screenshots.Capture(ctx, registry, screenshots.Source{HTML: "<p>go-screenshot</p>"}, options)
	if err != nil || !bytes.Equal(image, imageBuffer.Bytes()) {
		t.Fatal("hosted image did not match the fixture PNG")
	}
	for _, tc := range []struct {
		source  screenshots.Source
		options *screenshots.Options
		status  int
		key     string
	}{
		{screenshots.Source{URL: "file:///go-invalid-scheme"}, nil, 400, "hostedServices.error.invalidInput"},
		{screenshots.Source{HTML: strings.Repeat("x", 2_000_001)}, nil, 413, "hostedServices.error.inputTooLarge"},
		{screenshots.Source{HTML: "<p>go-budget</p>"}, &screenshots.Options{Width: 3840, Height: 3840, Scale: 3}, 400, "hostedServices.error.invalidInput"},
		{screenshots.Source{URL: "https://example.test/go-rate-limit"}, nil, 429, "hostedServices.error.rateLimited"},
		{screenshots.Source{HTML: "<p>go-wrong-meta</p>"}, options, 502, ""},
	} {
		_, err := provider.CaptureWithMeta(ctx, tc.source, tc.options)
		var failure *molecule.ServiceError
		if !errors.As(err, &failure) || failure.Status != tc.status || failure.Key != tc.key {
			t.Fatalf("expected screenshot failure %d %s, received %v", tc.status, tc.key, err)
		}
	}
	if total.Load() != 3 {
		t.Fatalf("local refusal was forwarded over the wire, %d total requests", total.Load())
	}
}
