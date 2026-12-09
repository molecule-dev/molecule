//go:build !js

package puppeteer_test

import (
	"bytes"
	"errors"
	"fmt"
	"image/color"
	"image/jpeg"
	"image/png"
	"net/http"
	"net/http/httptest"
	"os"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/screenshots/puppeteer"
	"github.com/molecule-dev/molecule/go/core/screenshots"
	"github.com/molecule-dev/molecule/go/internal/screenshotwire"
)

func TestChromiumLiveScreenshotPNGJPEGEgress(t *testing.T) {
	executable := os.Getenv("MOLECULE_TEST_CHROMIUM_EXECUTABLE")
	if executable == "" {
		t.Skip("set MOLECULE_TEST_CHROMIUM_EXECUTABLE to run the real Chromium fixture")
	}
	var requests atomic.Int32
	site := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		if r.URL.Path != "/go-page" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write([]byte(`<!doctype html><style>html,body{margin:0}main{height:300px;background:rgb(25,95,180)}</style><main>go-browser-fixture</main>`))
	}))
	defer site.Close()
	settings := puppeteer.Config{
		Executable: executable, Timeout: 20 * time.Second,
		DisableSandbox: os.Getenv("MOLECULE_TEST_CHROMIUM_NO_SANDBOX") == "1",
	}
	guarded, err := puppeteer.New(settings)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := guarded.Capture(t.Context(), screenshots.Source{URL: site.URL + "/go-page"}, nil); !errors.Is(err, puppeteer.ErrPrivateTarget) {
		t.Fatalf("default Chromium egress accepted private navigation, %v", err)
	}
	markup := fmt.Sprintf(`<!doctype html><style>html,body{margin:0;background:rgb(20,110,80)}</style><img width="12" height="12" src="%s/go-private-subresource">`, site.URL)
	buffer, err := guarded.Capture(t.Context(), screenshots.Source{HTML: markup}, &screenshots.Options{Width: 64, Height: 48, Scale: 2})
	if err != nil {
		t.Fatal(err)
	}
	if requests.Load() != 0 {
		t.Fatal("an HTML subresource reached the private server through default Chromium egress")
	}
	raster, err := png.Decode(bytes.NewReader(buffer))
	if err != nil || raster.Bounds().Dx() != 128 || raster.Bounds().Dy() != 96 ||
		color.NRGBAModel.Convert(raster.At(80, 30)) != (color.NRGBA{R: 20, G: 110, B: 80, A: 255}) {
		t.Fatal("real Chromium PNG did not match viewport scale and CSS color")
	}
	settings.AllowPrivateNetworks = true
	loopback, err := puppeteer.New(settings)
	if err != nil {
		t.Fatal(err)
	}
	data, err := loopback.Capture(t.Context(), screenshots.Source{URL: site.URL + "/go-page"}, &screenshots.Options{
		Width: 80, Height: 60, FullPage: true, Format: screenshots.JPEG, Quality: 82,
	})
	if err != nil {
		t.Fatal(err)
	}
	if requests.Load() < 1 {
		t.Fatal("Chromium did not navigate to the explicitly authorized local URL")
	}
	actual, err := jpeg.Decode(bytes.NewReader(data))
	if err != nil || actual.Bounds().Dx() != 80 || actual.Bounds().Dy() != 300 {
		t.Fatal("real Chromium JPEG did not use the page's full scroll height")
	}
	if width, height, ok := puppeteer.ImageDimensions(data); !ok || width != 80 || height != 300 {
		t.Fatalf("decoded screenshot dimensions = %dx%d, %t", width, height, ok)
	}
}

func TestChromiumLiveScreenshotFullPageLimits(t *testing.T) {
	executable := os.Getenv("MOLECULE_TEST_CHROMIUM_EXECUTABLE")
	if executable == "" {
		t.Skip("set MOLECULE_TEST_CHROMIUM_EXECUTABLE to run the real Chromium fixture")
	}
	provider, err := puppeteer.New(puppeteer.Config{
		Executable: executable, Timeout: 20 * time.Second,
		DisableSandbox: os.Getenv("MOLECULE_TEST_CHROMIUM_NO_SANDBOX") == "1",
	})
	if err != nil {
		t.Fatal(err)
	}
	page := func(claim string) screenshots.Source {
		return screenshots.Source{HTML: fmt.Sprintf(`<!doctype html><script>
Object.defineProperty(document.documentElement,'scrollHeight',{value:%s});
</script><main>go-full-page</main>`, claim)}
	}
	for _, fixture := range []struct {
		claim  string
		height int
	}{
		{"1000000", screenshotwire.MaxFullPage},
		{"Infinity", 24},
		{"'go-not-a-number'", 24},
	} {
		capture, err := provider.Capture(t.Context(), page(fixture.claim), &screenshots.Options{Width: 16, Height: 24, FullPage: true})
		if err != nil {
			t.Fatal(err)
		}
		width, height, ok := puppeteer.ImageDimensions(capture)
		if !ok || width != 16 || height != fixture.height {
			t.Fatalf("full-page geometry for %s returned %dx%d, want 16x%d", fixture.claim, width, height, fixture.height)
		}
	}
	_, err = provider.Capture(t.Context(), page("1000000"), &screenshots.Options{Width: 3840, Height: 32, Scale: 3, FullPage: true})
	if !errors.Is(err, screenshotwire.ErrLarge) {
		t.Fatalf("untrusted DOM measurement exceeded the raster budget: %v", err)
	}
}
