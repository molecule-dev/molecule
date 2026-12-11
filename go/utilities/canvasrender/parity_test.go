package canvasrender

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/core/pdf"
	"github.com/molecule-dev/molecule/go/core/screenshots"
)

type stubScreenshotProvider struct {
	lastSource  screenshots.Source
	lastOptions *screenshots.Options
	returnBytes []byte
	returnErr   error
}

func (s *stubScreenshotProvider) Capture(_ context.Context, source screenshots.Source, options *screenshots.Options) ([]byte, error) {
	s.lastSource = source
	if options != nil {
		cp := *options
		s.lastOptions = &cp
	}
	if s.returnErr != nil {
		return nil, s.returnErr
	}
	if s.returnBytes != nil {
		return s.returnBytes, nil
	}
	w := int(float64(options.Width) * options.Scale)
	h := int(float64(options.Height) * options.Scale)
	img := image.NewNRGBA(image.Rect(0, 0, w, h))
	for y := range h {
		for x := range w {
			img.SetNRGBA(x, y, color.NRGBA{R: 12, G: 34, B: 56, A: 255})
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

type stubPDFProvider struct {
	lastHTML    string
	lastOptions *pdf.Options
	returnBytes []byte
	returnErr   error
}

func (p *stubPDFProvider) FromHTML(_ context.Context, html string, options *pdf.Options) ([]byte, error) {
	p.lastHTML = html
	if options != nil {
		cp := *options
		p.lastOptions = &cp
	}
	if p.returnErr != nil {
		return nil, p.returnErr
	}
	return p.returnBytes, nil
}

func (p *stubPDFProvider) FromTemplate(context.Context, string, map[string]any, *pdf.Options) ([]byte, error) {
	return nil, pdf.ErrUnsupported
}
func (p *stubPDFProvider) Merge(context.Context, [][]byte) ([]byte, error) {
	return nil, pdf.ErrUnsupported
}
func (p *stubPDFProvider) AddWatermark(context.Context, []byte, string, *pdf.WatermarkOptions) ([]byte, error) {
	return nil, pdf.ErrUnsupported
}
func (p *stubPDFProvider) PageCount(context.Context, []byte) (int, error) {
	return 0, pdf.ErrUnsupported
}

func TestCanvasStubPNGAndPDFProviders(t *testing.T) {
	ctx := t.Context()
	// Unbonded screenshots provider returns ErrUnbonded on PNG.
	if _, err := New(Config{}).Render(ctx, Document{Width: 10, Height: 10, Layers: []Layer{}}, Options{Format: PNG}); !errors.Is(err, screenshots.ErrUnbonded) {
		t.Fatalf("unbonded PNG returned %v", err)
	}

	shots := &stubScreenshotProvider{}
	pdfStub := &stubPDFProvider{returnBytes: []byte("%PDF-1.4\n%%EOF\n")}
	renderer := New(Config{Screenshots: shots, PDF: pdfStub})

	opacity := 0.5
	doc := Document{
		Width:      10,
		Height:     8,
		Background: "#ffffff",
		Layers: []Layer{
			{Kind: "group", Opacity: &opacity, Children: []Layer{
				{Kind: "rect", X: 1, Y: 1, Width: 6, Height: 4, Radius: 2, Fill: "#ff0000"},
				{Kind: "text", X: 2, Y: 5, Text: "hi", Align: "center", Baseline: "top", Italic: true, Stroke: "#000000"},
			}},
		},
	}

	// Small output triggers min-viewport overscan + exact crop back to target pixels (5x4 at DPI 0.5).
	pngRes, err := renderer.Render(ctx, doc, Options{Format: PNG, DPI: 0.5})
	if err != nil || pngRes.ContentType != PNGContentType || pngRes.Extension != "png" {
		t.Fatalf("stub PNG render failed: %v", err)
	}
	decoded, err := png.DecodeConfig(bytes.NewReader(pngRes.Buffer))
	if err != nil || decoded.Width != 5 || decoded.Height != 4 {
		t.Fatalf("cropped overscan PNG = %dx%d, want 5x4 (%v)", decoded.Width, decoded.Height, err)
	}
	if shots.lastOptions == nil || !shots.lastOptions.TransparentBackground || shots.lastOptions.Width != 16 || shots.lastOptions.Height != 16 {
		t.Fatalf("unexpected screenshot options: %+v", shots.lastOptions)
	}
	for _, snippet := range []string{
		`Content-Security-Policy`,
		`preserveAspectRatio="none"`,
		`<polygon`,
		`fill-opacity="0.5"`,
		`stroke-opacity="0.5"`,
		`font-style="italic"`,
		`text-anchor="middle"`,
		`dominant-baseline="hanging"`,
	} {
		if !strings.Contains(shots.lastSource.HTML, snippet) {
			t.Fatalf("raster HTML missing %q", snippet)
		}
	}

	// Invalid DPI & oversized pixel budget fail with ErrDocument.
	if _, err := renderer.Render(ctx, doc, Options{Format: PNG, DPI: 5}); !errors.Is(err, ErrDocument) {
		t.Fatalf("DPI > 4 returned %v", err)
	}
	if _, err := renderer.Render(ctx, Document{Width: 4096, Height: 4096, Layers: []Layer{}}, Options{Format: PNG, DPI: 2}); !errors.Is(err, ErrDocument) {
		t.Fatalf("oversized raster returned %v", err)
	}

	// Corrupted PNG from provider fails with ErrRender.
	shots.returnBytes = []byte("not-a-png")
	if _, err := renderer.Render(ctx, doc, Options{Format: PNG}); !errors.Is(err, ErrRender) {
		t.Fatalf("corrupted provider PNG returned %v", err)
	}

	// PDF provider path.
	pdfRes, err := renderer.Render(ctx, doc, Options{Format: PDF, Width: 100, Height: 80})
	if err != nil || pdfRes.ContentType != PDFContentType || pdfRes.Extension != "pdf" {
		t.Fatalf("stub PDF render failed: %v", err)
	}
	if pdfStub.lastOptions == nil || pdfStub.lastOptions.Width != "100px" || pdfStub.lastOptions.Height != "80px" || !pdfStub.lastOptions.PrintBackground ||
		pdfStub.lastOptions.Margin == nil || pdfStub.lastOptions.Margin.Top != "0px" {
		t.Fatalf("unexpected PDF options: %+v", pdfStub.lastOptions)
	}
	pdfStub.returnBytes = []byte("not-a-pdf")
	if _, err := renderer.Render(ctx, doc, Options{Format: PDF}); !errors.Is(err, ErrRender) {
		t.Fatalf("invalid PDF bytes returned %v", err)
	}
}

func TestCanvasImageSourcesAndPortablePDFParity(t *testing.T) {
	ctx := t.Context()
	img := image.NewRGBA(image.Rect(0, 0, 2, 2))
	img.SetRGBA(0, 0, color.RGBA{R: 255, A: 255})
	var pngBuf, jpgBuf bytes.Buffer
	if err := png.Encode(&pngBuf, img); err != nil {
		t.Fatal(err)
	}
	if err := jpeg.Encode(&jpgBuf, img, &jpeg.Options{Quality: 90}); err != nil {
		t.Fatal(err)
	}
	b64PNG := base64.StdEncoding.EncodeToString(pngBuf.Bytes())

	renderer := New(Config{})

	// Data URI without leading "data:" prefix (matches TS renderSvg.ts line 164), Buffer JPEG, and empty path d="".
	doc := Document{
		Width:      40,
		Height:     30,
		Background: "rgb(255, 0, 128)",
		Layers: []Layer{
			{Kind: "image", X: 0, Y: 0, Width: 10, Height: 10, Data: "image/png;base64," + b64PNG},
			{Kind: "image", X: 10, Y: 0, Width: 10, Height: 10, Buffer: jpgBuf.Bytes(), MIMEType: "image/jpeg"},
			{Kind: "path", D: "", Stroke: "#000000"},
		},
	}
	svgRes, err := renderer.Render(ctx, doc, Options{Format: SVG})
	if err != nil {
		t.Fatalf("SVG render with normalized data URI & JPEG buffer failed: %v", err)
	}
	svgStr := string(svgRes.Buffer)
	if !strings.Contains(svgStr, "data:image/png;base64,") || !strings.Contains(svgStr, "data:image/jpeg;base64,") || !strings.Contains(svgStr, `<path d=""`) {
		t.Fatalf("SVG missing expected image data URIs or empty path: %s", svgStr)
	}

	// Multiple image sources or mismatched MIME rejected with ErrImage.
	for _, bad := range []Layer{
		{Kind: "image", X: 0, Y: 0, Width: 10, Height: 10, Data: "data:image/png;base64," + b64PNG, Buffer: pngBuf.Bytes()},
		{Kind: "image", X: 0, Y: 0, Width: 10, Height: 10, Buffer: pngBuf.Bytes(), MIMEType: "image/jpeg"},
		{Kind: "image", X: 0, Y: 0, Width: 10, Height: 10},
	} {
		if _, err := renderer.Render(ctx, Document{Width: 20, Height: 20, Layers: []Layer{bad}}, Options{Format: SVG}); !errors.Is(err, ErrImage) {
			t.Fatalf("invalid image layer returned %v", err)
		}
	}

	// Portable PDF handles #rgb, rgb(), fallback named color, and JS toFixed(4) half-away-from-zero tie (0.03125 -> 0.0313).
	for _, tc := range []struct {
		bg   string
		want string
	}{
		{"#f00", "1 0 0 rg"},
		{"rgb(0, 255, 0)", "0 1 0 rg"},
		{"rebeccapurple", "1 1 1 rg"},
	} {
		pdfRes, err := renderer.Render(ctx, Document{Width: 50, Height: 50, Background: tc.bg, Layers: []Layer{}}, Options{Format: PDF, Width: 50.03125, Height: 50})
		if err != nil || !bytes.Contains(pdfRes.Buffer, []byte(tc.want)) || !bytes.Contains(pdfRes.Buffer, []byte("/MediaBox [0 0 50.0313 50]")) {
			t.Fatalf("portable PDF for %q failed (err=%v)", tc.bg, err)
		}
	}

	// HTTP handler: 405 Method Not Allowed, 200 PDF binary response, 500 on unbonded PNG.
	handler, err := renderer.Handler(HandlerOptions{Filename: "export"})
	if err != nil {
		t.Fatal(err)
	}
	getRec := httptest.NewRecorder()
	handler.ServeHTTP(getRec, httptest.NewRequest(http.MethodGet, "/canvas/render", nil))
	if getRec.Code != http.StatusMethodNotAllowed || getRec.Header().Get("Allow") != http.MethodPost {
		t.Fatalf("GET /canvas/render => %d Allow=%q", getRec.Code, getRec.Header().Get("Allow"))
	}

	pdfRec := httptest.NewRecorder()
	handler.ServeHTTP(pdfRec, httptest.NewRequest(http.MethodPost, "/canvas/render", strings.NewReader(`{"doc":{"width":40,"height":30,"layers":[]},"options":{"format":"pdf"}}`)))
	if pdfRec.Code != http.StatusOK || pdfRec.Header().Get("Content-Type") != PDFContentType ||
		pdfRec.Header().Get("Content-Disposition") != `attachment; filename="export.pdf"` || !bytes.HasPrefix(pdfRec.Body.Bytes(), []byte("%PDF-1.4\n")) {
		t.Fatalf("HTTP PDF response invalid: code=%d ct=%q", pdfRec.Code, pdfRec.Header().Get("Content-Type"))
	}

	unbondedRec := httptest.NewRecorder()
	handler.ServeHTTP(unbondedRec, httptest.NewRequest(http.MethodPost, "/canvas/render", strings.NewReader(`{"doc":{"width":40,"height":30,"layers":[]},"options":{"format":"png"}}`)))
	if unbondedRec.Code != http.StatusInternalServerError {
		t.Fatalf("unbonded HTTP PNG => %d, want 500", unbondedRec.Code)
	}
}
