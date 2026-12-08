package canvasrender

import (
	"bytes"
	"context"
	"encoding/xml"
	"errors"
	"image"
	"image/color"
	"image/png"
	"os"
	"strings"
	"testing"
	"time"

	chromepdf "github.com/molecule-dev/molecule/go/bonds/pdf/puppeteer"
	chromeshot "github.com/molecule-dev/molecule/go/bonds/screenshots/puppeteer"
)

func TestCanvasSVGShapesAndScopedImageResolution(t *testing.T) {
	ctx := t.Context()
	var encoded bytes.Buffer
	frame := image.NewRGBA(image.Rect(0, 0, 2, 2))
	frame.SetRGBA(0, 0, color.RGBA{R: 255, A: 255})
	if err := png.Encode(&encoded, frame); err != nil {
		t.Fatal(err)
	}
	app := New(Config{ResolveImage: func(_ context.Context, source string) ([]byte, error) {
		if source != "go-image" {
			return nil, ErrImage
		}
		return encoded.Bytes(), nil
	}})
	alpha := .5
	doc := Document{Width: 80, Height: 64, Background: "#ffffff", Layers: []Layer{{Kind: "group", X: 5, Y: 3, Opacity: &alpha,
		Children: []Layer{{Kind: "rect", X: 10, Y: 12, Width: 20, Height: 13, Radius: 2, Fill: "rgba(0, 100, 255, 0.5)"},
			{Kind: "ellipse", Width: 4, Height: 5, Stroke: "red"}, {Kind: "line", X1: 2, X2: 4, Stroke: "blue"},
			{Kind: "path", D: "M0 0 L2 4 Z", Fill: "black"}, {Kind: "text", X: 2, Y: 4, Text: "go <sample> & output", FontWeight: 600},
			{Kind: "image", Width: 4, Height: 4, Src: "go-image"}}}}}
	result, err := app.Render(ctx, doc, Options{Format: SVG, Width: 100, Height: 80})
	if err != nil || result.Extension != "svg" || result.ContentType != "image/svg+xml" {
		t.Fatalf("the canvas did not return a valid SVG result: %v", err)
	}
	var parsed struct {
		XMLName xml.Name
		Width   string `xml:"width,attr"`
		Height  string `xml:"height,attr"`
	}
	if err := xml.Unmarshal(result.Buffer, &parsed); err != nil || parsed.XMLName.Local != "svg" || parsed.Width != "100" || parsed.Height != "80" {
		t.Fatal("the SVG was malformed or incorrect dimensions were applied")
	}
	svg := string(result.Buffer)
	for _, expected := range []string{`viewBox="0 0 80 64"`, `transform="translate(5,3)"`, `opacity="0.5"`,
		`font-weight="600"`, "go &lt;sample&gt; &amp; output", "data:image/png;base64,"} {
		if !strings.Contains(svg, expected) {
			t.Fatalf("canvas structure did not include %q", expected)
		}
	}
	if _, err := New(Config{}).Render(ctx, doc, Options{Format: SVG}); !errors.Is(err, ErrImage) {
		t.Fatalf("unresolved image returned %v", err)
	}
	doc.Layers[0].Children[0].Fill = "url(go-unapproved-image)"
	if _, err := app.Render(ctx, doc, Options{Format: SVG}); !errors.Is(err, ErrDocument) {
		t.Fatalf("an external paint reference returned %v", err)
	}
}

func TestCanvasChromiumPNGAndPDFLive(t *testing.T) {
	bin := os.Getenv("MOLECULE_TEST_CHROMIUM_EXECUTABLE")
	if bin == "" {
		t.Skip("set MOLECULE_TEST_CHROMIUM_EXECUTABLE to render PNG and PDF in Chromium")
	}
	options := chromeshot.Config{Executable: bin, Timeout: 20 * time.Second,
		DisableSandbox: os.Getenv("MOLECULE_TEST_CHROMIUM_NO_SANDBOX") == "1"}
	raster, err := chromeshot.New(options)
	if err != nil {
		t.Fatal(err)
	}
	documents, err := chromepdf.New(chromepdf.Config{Browser: options})
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	app := New(Config{Screenshots: raster, PDF: documents})
	doc := Document{Width: 80, Height: 64, Background: "#ffffff", Layers: []Layer{
		{Kind: "rect", X: 4, Y: 4, Width: 35, Height: 26, Fill: "#e02020"},
		{Kind: "text", X: 4, Y: 47, FontSize: 11, Text: "go canvas fixture"},
	}}
	bitmap, err := app.Render(ctx, doc, Options{Format: PNG, DPI: 2})
	if err != nil || bitmap.ContentType != "image/png" {
		t.Fatalf("Chromium did not render a canvas PNG: %v", err)
	}
	output, err := png.Decode(bytes.NewReader(bitmap.Buffer))
	if err != nil || output.Bounds().Dx() != 160 || output.Bounds().Dy() != 128 {
		t.Fatal("the rasterized canvas did not use the requested DPI and dimensions")
	}
	r, g, b, _ := output.At(12, 12).RGBA()
	if r < 0xc000 || g > 0x4000 || b > 0x4000 {
		t.Fatal("the rectangle was missing from the rasterized canvas")
	}
	printed, err := app.Render(ctx, doc, Options{Format: PDF})
	if err != nil || printed.ContentType != "application/pdf" {
		t.Fatalf("Chromium did not print a canvas PDF: %v", err)
	}
	if pages, err := documents.PageCount(ctx, printed.Buffer); err != nil || pages != 1 {
		t.Fatalf("the canvas PDF was not a one-page print: %v", err)
	}
}
