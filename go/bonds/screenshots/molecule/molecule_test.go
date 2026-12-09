package molecule_test

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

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
			w.Header().Set("Retry-After", "4")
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
		if tc.status == http.StatusTooManyRequests && (failure.RetryAfter == nil || *failure.RetryAfter != 4*time.Second ||
			!strings.Contains(failure.Hint, "retry")) {
			t.Fatal("the screenshot refusal did not retain its retry guidance")
		}
	}
	if total.Load() != 3 {
		t.Fatalf("local refusal was forwarded over the wire, %d total requests", total.Load())
	}
}

func TestHostedScreenshotJPEGMetadataAndCredentialScope(t *testing.T) {
	const key = "go-screenshot-env-fixture"
	const target = "https://example.test/go-jpeg"
	var imageBuffer bytes.Buffer
	if err := jpeg.Encode(&imageBuffer, image.NewNRGBA(image.Rect(0, 0, 48, 30)), &jpeg.Options{Quality: 80}); err != nil {
		t.Fatal("could not encode the JPEG screenshot fixture")
	}
	expected := molecule.Result{Data: base64.StdEncoding.EncodeToString(imageBuffer.Bytes()), MIMEType: "image/jpeg",
		Width: 48, Height: 30, Bytes: imageBuffer.Len()}
	var calls atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		var body struct {
			screenshots.Source
			Options *screenshots.Options
		}
		if r.Method != http.MethodPost || r.URL.Path != "/screenshots/capture" ||
			r.Header.Get("Authorization") != "Bearer "+key || json.NewDecoder(r.Body).Decode(&body) != nil ||
			body.URL != target || body.HTML != "" || body.Options == nil || body.Options.Format != screenshots.JPEG ||
			body.Options.Width != 32 || body.Options.Height != 20 || body.Options.Scale != 1.5 ||
			body.Options.Quality != 80 || body.Options.DelayMS != 5 {
			t.Error("hosted screenshot options or credential scope changed")
		}
		_ = json.NewEncoder(w).Encode(expected)
	}))
	t.Cleanup(upstream.Close)
	t.Setenv("MOLECULE_SERVICES_URL", upstream.URL+"/")
	t.Setenv("MOLECULE_API_KEY", key)
	provider, err := molecule.New(molecule.Config{})
	if err != nil || provider.Name() != "molecule" {
		t.Fatal("could not configure the hosted screenshot from its scoped environment")
	}
	opts := &screenshots.Options{Width: 32, Height: 20, Format: screenshots.JPEG, Scale: 1.5, Quality: 80, DelayMS: 5}
	value, err := provider.CaptureWithMeta(t.Context(), screenshots.Source{URL: target}, opts)
	if err != nil || value.Width != expected.Width || value.Height != expected.Height || value.MIMEType != expected.MIMEType ||
		value.Bytes != expected.Bytes || value.Data != expected.Data || !bytes.Equal(value.Image(), imageBuffer.Bytes()) {
		t.Fatal("hosted JPEG metadata or raster bytes did not match the fixture")
	}
	exposed := value.Image()
	exposed[0] = 0
	if !bytes.Equal(value.Image(), imageBuffer.Bytes()) {
		t.Fatal("mutating a returned raster changed the provider's receipt")
	}
	override, err := molecule.New(molecule.Config{ServicesURL: upstream.URL + "/go-unrelated"})
	if err != nil {
		t.Fatal("could not configure the separate hosted screenshot origin")
	}
	var refusal *molecule.ServiceError
	if _, err := override.Capture(t.Context(), screenshots.Source{URL: target}, opts); !errors.As(err, &refusal) ||
		refusal.Status != http.StatusUnauthorized || !strings.Contains(refusal.Hint, "broker:screenshots") {
		t.Fatal("a separate endpoint inherited the ambient project key or lost its setup guidance")
	}
	if _, err := provider.Capture(t.Context(), screenshots.Source{URL: target, HTML: "<p>go-duplicate-source</p>"}, opts); !errors.As(err, &refusal) ||
		refusal.Status != http.StatusBadRequest || calls.Load() != 1 {
		t.Fatal("an ambiguous screenshot source was sent to the hosted service")
	}
	definitions := molecule.SecretDefinitions()
	if len(definitions) != 1 || definitions[0].Key != "MOLECULE_API_KEY" ||
		definitions[0].Required == nil || !*definitions[0].Required {
		t.Fatal("hosted screenshots did not advertise the required project key")
	}
}
