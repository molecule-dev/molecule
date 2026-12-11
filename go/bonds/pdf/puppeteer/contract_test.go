//go:build !js

package puppeteer

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"image"
	"image/jpeg"
	"image/png"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/pdf/pdfkit"
	"github.com/molecule-dev/molecule/go/core/pdf"
)

func makeDummyBrowser(t *testing.T) string {
	t.Helper()
	bin := filepath.Join(t.TempDir(), "fake-chromium")
	if err := os.WriteFile(bin, []byte("#!/bin/sh\nexit 1\n"), 0700); err != nil {
		t.Fatal(err)
	}
	return bin
}

func TestPDFPuppeteerOptionsAndTemplateContract(t *testing.T) {
	bin := makeDummyBrowser(t)

	// Invalid Config rejected by New.
	if _, err := New(Config{Browser: BrowserConfig{Executable: filepath.Join(t.TempDir(), "missing")}}); err == nil {
		t.Fatal("expected New with missing browser executable to fail")
	}
	if _, err := New(Config{Browser: BrowserConfig{Executable: bin}, TemplateOpenDelimiter: strings.Repeat("{", 33)}); err == nil {
		t.Fatal("expected oversized template delimiter to fail")
	}
	if _, err := New(Config{Browser: BrowserConfig{Executable: bin}, PopplerPath: filepath.Join(t.TempDir(), "missing-pdftoppm")}); err == nil {
		t.Fatal("expected missing PopplerPath to fail")
	}

	provider, err := New(Config{
		Browser:                BrowserConfig{Executable: bin, Timeout: 5 * time.Second},
		TemplateOpenDelimiter:  "[[",
		TemplateCloseDelimiter: "]]",
	})
	if err != nil {
		t.Fatal(err)
	}
	defer provider.Close()
	if provider.Name() != "puppeteer" {
		t.Fatalf("Name() = %q, want puppeteer", provider.Name())
	}

	// Verify printOptions for every standard page format, custom units (including uppercase), margins, headers/footers, scale, and pageRanges.
	for format, expected := range paperInches {
		params, err := printOptions(&pdf.Options{Format: format})
		if err != nil || math.Abs(params.PaperWidth-expected[0]) > 1e-6 || math.Abs(params.PaperHeight-expected[1]) > 1e-6 {
			t.Fatalf("format %s => %v x %v (%v)", format, params.PaperWidth, params.PaperHeight, err)
		}
	}
	defParams, err := printOptions(nil)
	if err != nil || math.Abs(defParams.PaperWidth-paperInches[pdf.A4][0]) > 1e-6 || *defParams.DisplayHeaderFooter {
		t.Fatalf("default printOptions = %+v, %v", defParams, err)
	}
	custom, err := printOptions(&pdf.Options{
		Width:           "210MM",
		Height:          "11IN",
		Landscape:       true,
		Scale:           1.25,
		PrintBackground: true,
		PageRanges:      "1-2, 4",
		HeaderTemplate:  "<span>head</span>",
		FooterTemplate:  "<span>foot</span>",
		Margin:          &pdf.Margin{Top: "2.54CM", Right: "72PT", Bottom: "96PX", Left: "48"},
	})
	if err != nil || math.Abs(custom.PaperWidth-210.0/25.4) > 1e-6 || math.Abs(custom.PaperHeight-11) > 1e-6 ||
		math.Abs(*custom.MarginTop-1) > 1e-6 || math.Abs(*custom.MarginRight-1) > 1e-6 ||
		math.Abs(*custom.MarginBottom-1) > 1e-6 || math.Abs(*custom.MarginLeft-0.5) > 1e-6 ||
		!*custom.DisplayHeaderFooter || !*custom.PrintBackground || !*custom.Landscape {
		t.Fatalf("custom printOptions mismatch: %+v, %v", custom, err)
	}

	// Invalid printOptions and oversized HTML fail before Chromium launches.
	for _, opts := range []*pdf.Options{
		{Format: pdf.PageFormat("B5")},
		{Width: "0.1in"},
		{Height: "101in"},
		{Width: "badunit"},
		{Scale: 0.05},
		{Scale: 2.5},
		{PageRanges: "1;drop"},
		{HeaderTemplate: strings.Repeat("a", (1<<20)+1)},
		{Width: "4in", Height: "6in", Margin: &pdf.Margin{Left: "2in", Right: "2in"}},
		{Width: "4in", Height: "6in", Landscape: true, Margin: &pdf.Margin{Top: "2in", Bottom: "2in"}},
	} {
		if _, err := printOptions(opts); !errors.Is(err, pdf.ErrDocument) {
			t.Fatalf("invalid printOptions(%+v) returned %v, want ErrDocument", opts, err)
		}
	}
	if _, err := provider.FromHTML(t.Context(), strings.Repeat("x", (2<<20)+1), nil); !errors.Is(err, pdf.ErrDocument) {
		t.Fatalf("oversized HTML returned %v, want ErrDocument", err)
	}
	cancelled, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := provider.FromTemplate(cancelled, "<p>[[name]]</p>", map[string]any{"name": "ok"}, nil); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled FromTemplate returned %v, want context.Canceled", err)
	}
}

func TestPDFPuppeteerEditAndRasterContract(t *testing.T) {
	if _, err := os.Stat("/bin/sh"); err != nil {
		t.Skip("/bin/sh is required for stub pdftoppm contract test")
	}
	bin := makeDummyBrowser(t)

	// Build real multi-page PDF fixtures using pure-Go pdfkit.
	kit, err := pdfkit.New(pdfkit.Config{})
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	pageOne, err := kit.FromHTML(ctx, "<h1>First</h1>", &pdf.Options{Format: pdf.Letter})
	if err != nil {
		t.Fatal(err)
	}
	pageTwo, err := kit.FromHTML(ctx, "<h1>Second</h1>", &pdf.Options{Format: pdf.Letter, Landscape: true})
	if err != nil {
		t.Fatal(err)
	}

	// Build fake pdftoppm that encodes a PNG or JPEG with the exact -scale-to-x / -scale-to-y requested.
	dir := t.TempDir()
	argsLog := filepath.Join(dir, "poppler.log")
	writeRaster := func(name string, w, h int, isJPEG bool) string {
		img := image.NewNRGBA(image.Rect(0, 0, w, h))
		var buf bytes.Buffer
		if isJPEG {
			if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: 85}); err != nil {
				t.Fatal(err)
			}
		} else {
			if err := png.Encode(&buf, img); err != nil {
				t.Fatal(err)
			}
		}
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, buf.Bytes(), 0600); err != nil {
			t.Fatal(err)
		}
		return p
	}
	// Letter portrait 612x792pt at 72 DPI -> round(612*72/96)=459 x round(792*72/96)=594
	// Letter landscape 792x612pt at 72 DPI -> 594 x 459
	portraitPNG := writeRaster("p.png", 459, 594, false)
	landscapePNG := writeRaster("l.png", 594, 459, false)
	portraitJPG := writeRaster("p.jpg", 459, 594, true)
	landscapeJPG := writeRaster("l.jpg", 594, 459, true)

	fakePoppler := filepath.Join(dir, "fake-pdftoppm")
	script := fmt.Sprintf(`#!/bin/sh
echo "$*" >> %q
fmt=png
w=0
while [ $# -gt 0 ]; do
  case "$1" in
    -jpeg) fmt=jpeg ;;
    -scale-to-x) shift; w="$1" ;;
  esac
  shift
done
if [ "$fmt" = "jpeg" ]; then
  if [ "$w" = "594" ]; then cat %q; else cat %q; fi
else
  if [ "$w" = "594" ]; then cat %q; else cat %q; fi
fi
`, argsLog, landscapeJPG, portraitJPG, landscapePNG, portraitPNG)
	if err := os.WriteFile(fakePoppler, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}

	provider, err := New(Config{
		Browser:     BrowserConfig{Executable: bin, Timeout: 5 * time.Second},
		PopplerPath: fakePoppler,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer provider.Close()

	// Merge, PageCount, GetMetadata, AddWatermark on real PDFs.
	merged, err := provider.Merge(ctx, [][]byte{pageOne, pageTwo})
	if err != nil {
		t.Fatal(err)
	}
	if count, err := provider.PageCount(ctx, merged); err != nil || count != 2 {
		t.Fatalf("PageCount = %d (%v), want 2", count, err)
	}
	meta, err := provider.GetMetadata(ctx, merged)
	if err != nil || meta.PageCount != 2 {
		t.Fatalf("GetMetadata = %+v (%v)", meta, err)
	}
	if emptyMerged, err := provider.Merge(ctx, nil); err != nil || !bytes.HasPrefix(emptyMerged, []byte("%PDF-")) {
		t.Fatalf("empty Merge failed: %v", err)
	}
	rot, size, opacity := -30.0, 22.0, 0.5
	marked, err := provider.AddWatermark(ctx, merged, "CONFIDENTIAL", &pdf.WatermarkOptions{
		FontSize: &size, Rotation: &rot, Opacity: &opacity, Color: "rgba(255, 0, 0, 0.5)",
	})
	if err != nil {
		t.Fatal(err)
	}
	if count, err := provider.PageCount(ctx, marked); err != nil || count != 2 {
		t.Fatalf("watermarked PageCount = %d (%v), want 2", count, err)
	}
	if _, err := provider.AddWatermark(ctx, merged, "bad\nline", nil); err == nil {
		t.Fatal("multiline watermark was accepted")
	}
	if _, err := provider.PageCount(ctx, []byte("not-a-pdf")); !errors.Is(err, pdf.ErrDocument) {
		t.Fatalf("invalid PDF PageCount returned %v", err)
	}

	// ToImages page selection order, skipping out-of-range, duplicates, PNG and JPEG formats.
	pngImages, err := provider.ToImages(ctx, merged, &pdf.RenderOptions{
		Format: "png", DPI: 72, Pages: []int{2, 99, 1, 0, 2},
	})
	if err != nil || len(pngImages) != 3 {
		t.Fatalf("ToImages PNG returned %d images (%v), want 3", len(pngImages), err)
	}
	for i, want := range [][2]int{{594, 459}, {459, 594}, {594, 459}} {
		cfg, err := png.DecodeConfig(bytes.NewReader(pngImages[i]))
		if err != nil || cfg.Width != want[0] || cfg.Height != want[1] {
			t.Fatalf("PNG page %d = %dx%d (%v), want %dx%d", i, cfg.Width, cfg.Height, err, want[0], want[1])
		}
	}
	jpgImages, err := provider.ToImages(ctx, merged, &pdf.RenderOptions{
		Format: "jpeg", DPI: 72, Quality: 88, Pages: []int{1, 2},
	})
	if err != nil || len(jpgImages) != 2 {
		t.Fatalf("ToImages JPEG returned %d images (%v), want 2", len(jpgImages), err)
	}
	logged, err := os.ReadFile(argsLog)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(logged), "-jpeg -jpegopt quality=88") || !strings.Contains(string(logged), "-cropbox -scale-dimension-before-rotation") {
		t.Fatalf("poppler argv missing expected flags:\n%s", string(logged))
	}

	// Empty Pages slice returns 0 images; invalid options rejected; absent poppler returns ErrUnsupported.
	if emptyImgs, err := provider.ToImages(ctx, merged, &pdf.RenderOptions{Pages: []int{}}); err != nil || len(emptyImgs) != 0 {
		t.Fatalf("empty pages returned %d (%v)", len(emptyImgs), err)
	}
	for _, bad := range []*pdf.RenderOptions{
		{Format: "webp"},
		{DPI: -1},
		{DPI: 1201},
		{Format: "jpeg", Quality: 101},
		{Pages: make([]int, 101)},
	} {
		if _, err := provider.ToImages(ctx, merged, bad); !errors.Is(err, pdf.ErrDocument) {
			t.Fatalf("invalid ToImages(%+v) returned %v, want ErrDocument", bad, err)
		}
	}
	provider.poppler = ""
	if _, err := provider.ToImages(ctx, merged, nil); !errors.Is(err, pdf.ErrUnsupported) {
		t.Fatalf("ToImages without poppler returned %v, want ErrUnsupported", err)
	}
}
