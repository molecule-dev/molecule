//go:build !js

package puppeteer_test

import (
	"bytes"
	"errors"
	"image"
	"image/jpeg"
	"image/png"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/screenshots/puppeteer"
	"github.com/molecule-dev/molecule/go/core/screenshots"
	"github.com/molecule-dev/molecule/go/internal/screenshotwire"
)

func TestScreenshotsPuppeteerContractAndValidation(t *testing.T) {
	// Missing executable fails construction.
	if _, err := puppeteer.New(puppeteer.Config{Executable: filepath.Join(t.TempDir(), "missing-chrome")}); err == nil {
		t.Fatal("expected New with missing executable to fail")
	}

	bin := filepath.Join(t.TempDir(), "fake-chromium")
	if err := os.WriteFile(bin, []byte("#!/bin/sh\nexit 1\n"), 0700); err != nil {
		t.Fatal(err)
	}
	provider, err := puppeteer.New(puppeteer.Config{Executable: bin, Timeout: 5 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	defer provider.Close()
	if provider.Name() != "puppeteer" {
		t.Fatalf("Name() = %q, want puppeteer", provider.Name())
	}

	// ImageDimensions parity for PNG, JPEG, invalid, empty, and non-PNG/JPEG formats.
	img := image.NewNRGBA(image.Rect(0, 0, 19, 13))
	var pngBuf, jpgBuf bytes.Buffer
	if err := png.Encode(&pngBuf, img); err != nil {
		t.Fatal(err)
	}
	if err := jpeg.Encode(&jpgBuf, img, &jpeg.Options{Quality: 85}); err != nil {
		t.Fatal(err)
	}
	if w, h, ok := puppeteer.ImageDimensions(pngBuf.Bytes()); !ok || w != 19 || h != 13 {
		t.Fatalf("PNG ImageDimensions = %dx%d (%t), want 19x13", w, h, ok)
	}
	if w, h, ok := puppeteer.ImageDimensions(jpgBuf.Bytes()); !ok || w != 19 || h != 13 {
		t.Fatalf("JPEG ImageDimensions = %dx%d (%t), want 19x13", w, h, ok)
	}
	for _, bad := range [][]byte{nil, []byte("not-an-image"), []byte("GIF89a\x01\x00\x01\x00\x00\x00\x00;")} {
		if _, _, ok := puppeteer.ImageDimensions(bad); ok {
			t.Fatalf("ImageDimensions unexpectedly accepted %q", string(bad))
		}
	}

	// Capture source & option limit validation fires before Chromium launches.
	ctx := t.Context()
	invalidCases := []struct {
		name    string
		source  screenshots.Source
		options *screenshots.Options
		wantErr error
	}{
		{"empty-source", screenshots.Source{}, nil, screenshotwire.ErrInvalid},
		{"both-url-and-html", screenshots.Source{URL: "https://example.com", HTML: "<p>hi</p>"}, nil, screenshotwire.ErrInvalid},
		{"whitespace-url", screenshots.Source{URL: "   "}, nil, screenshotwire.ErrInvalid},
		{"file-scheme-url", screenshots.Source{URL: "file:///etc/passwd"}, nil, screenshotwire.ErrInvalid},
		{"ftp-scheme-url", screenshots.Source{URL: "ftp://example.com/a"}, nil, screenshotwire.ErrInvalid},
		{"userinfo-url", screenshots.Source{URL: "https://user:pass@example.com/"}, nil, screenshotwire.ErrInvalid},
		{"url-over-2048", screenshots.Source{URL: "https://example.com/" + strings.Repeat("a", 2048)}, nil, screenshotwire.ErrInvalid},
		{"html-over-2m", screenshots.Source{HTML: strings.Repeat("a", 2_000_001)}, nil, screenshotwire.ErrLarge},
		{"width-too-small", screenshots.Source{HTML: "<p>x</p>"}, &screenshots.Options{Width: 15}, screenshotwire.ErrInvalid},
		{"width-too-large", screenshots.Source{HTML: "<p>x</p>"}, &screenshots.Options{Width: 3841}, screenshotwire.ErrInvalid},
		{"height-too-small", screenshots.Source{HTML: "<p>x</p>"}, &screenshots.Options{Height: 15}, screenshotwire.ErrInvalid},
		{"height-too-large", screenshots.Source{HTML: "<p>x</p>"}, &screenshots.Options{Height: 3841}, screenshotwire.ErrInvalid},
		{"scale-too-low", screenshots.Source{HTML: "<p>x</p>"}, &screenshots.Options{Scale: 0.5}, screenshotwire.ErrInvalid},
		{"scale-too-high", screenshots.Source{HTML: "<p>x</p>"}, &screenshots.Options{Scale: 3.1}, screenshotwire.ErrInvalid},
		{"scale-nan", screenshots.Source{HTML: "<p>x</p>"}, &screenshots.Options{Scale: math.NaN()}, screenshotwire.ErrInvalid},
		{"bad-format", screenshots.Source{HTML: "<p>x</p>"}, &screenshots.Options{Format: screenshots.Format("webp")}, screenshotwire.ErrInvalid},
		{"quality-negative", screenshots.Source{HTML: "<p>x</p>"}, &screenshots.Options{Format: screenshots.JPEG, Quality: -1}, screenshotwire.ErrInvalid},
		{"quality-over-100", screenshots.Source{HTML: "<p>x</p>"}, &screenshots.Options{Format: screenshots.JPEG, Quality: 101}, screenshotwire.ErrInvalid},
		{"delay-negative", screenshots.Source{HTML: "<p>x</p>"}, &screenshots.Options{DelayMS: -1}, screenshotwire.ErrInvalid},
		{"delay-over-5000", screenshots.Source{HTML: "<p>x</p>"}, &screenshots.Options{DelayMS: 5001}, screenshotwire.ErrInvalid},
		{"transparent-jpeg", screenshots.Source{HTML: "<p>x</p>"}, &screenshots.Options{Format: screenshots.JPEG, TransparentBackground: true}, screenshotwire.ErrInvalid},
		{"viewport-budget", screenshots.Source{HTML: "<p>x</p>"}, &screenshots.Options{Width: 3840, Height: 2160, Scale: 3}, screenshotwire.ErrInvalid},
	}
	for _, tc := range invalidCases {
		if _, err := provider.Capture(ctx, tc.source, tc.options); !errors.Is(err, tc.wantErr) {
			t.Fatalf("%s: Capture returned %v, want %v", tc.name, err, tc.wantErr)
		}
	}

	// Private targets are refused with ErrPrivateTarget before Chromium launches.
	for _, target := range []string{
		"http://127.0.0.1/page",
		"http://localhost:8080/page",
		"http://169.254.169.254/latest/meta-data/",
		"http://10.0.0.1/internal",
		"http://[::1]/page",
	} {
		if _, err := provider.Capture(ctx, screenshots.Source{URL: target}, nil); !errors.Is(err, puppeteer.ErrPrivateTarget) {
			t.Fatalf("private URL %q returned %v, want ErrPrivateTarget", target, err)
		}
	}

	// Close is idempotent.
	if err := provider.Close(); err != nil {
		t.Fatal(err)
	}
}
