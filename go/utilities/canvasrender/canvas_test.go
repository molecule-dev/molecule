package canvasrender

import (
	"bytes"
	"context"
	"encoding/json"
	"encoding/xml"
	"errors"
	"image"
	"image/color"
	"image/png"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/pdf/pdfkit"
	chromepdf "github.com/molecule-dev/molecule/go/bonds/pdf/puppeteer"
	chromeshot "github.com/molecule-dev/molecule/go/bonds/screenshots/puppeteer"
)

type canvasHTTPCase struct{ Body, Message string }

func TestCanvasHTTPContract(t *testing.T) {
	renderer := New(Config{})
	if _, err := renderer.Handler(HandlerOptions{Filename: "go-report\r\nBad: value"}); err == nil {
		t.Fatal("unsafe filename was accepted at construction")
	}
	const body = `{"document":{"width":22,"height":14,"layers":[{"kind":"group","x":1,"children":[{"kind":"rect","x":2,"y":3,"width":7,"height":4,"fill":"red"}]}]},"options":{"format":"svg"}}`
	var validationCalls int
	handler, err := renderer.Handler(HandlerOptions{Filename: "go-report", Validate: func(_ context.Context, doc Document, opts Options) error {
		validationCalls++
		if doc.Width != 22 || opts.Format != SVG {
			return errors.New("unsupported document")
		}
		return nil
	}})
	if err != nil {
		t.Fatal(err)
	}
	cases := []canvasHTTPCase{
		{`[]`, "Request body must be a JSON object"},
		{`{"doc":[]}`, "Request body must contain `doc` (the canvas document)"},
		{`{"doc":{"width":22,"height":14,"layers":null}}`, "doc.layers must be an array"},
		{`{"doc":{"width":"22","height":14,"layers":[]}}`, "doc.width and doc.height must be numbers"},
		{strings.Replace(body, `"svg"`, `"jpg"`, 1), "options.format must be one of: png, svg, pdf"},
		{strings.Replace(body, `"height":14`, `"height":14,"background":null`, 1), "doc dimensions and background must be valid"},
		{strings.Replace(body, `"width":7`, `"width":null`, 1), "doc.layers contains a malformed layer"},
		{strings.Replace(body, `"format":"svg"`, `"format":"svg","dpi":null`, 1), "options.width, options.height and options.dpi must be numbers"},
		{strings.Replace(body, `"width":22`, `"width":21`, 1), "unsupported document"},
	}
	for _, test := range cases {
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, httptest.NewRequest("POST", "/canvas/render", strings.NewReader(test.Body)))
		var decoded map[string]string
		if response.Code != 400 || json.Unmarshal(response.Body.Bytes(), &decoded) != nil || decoded["error"] != test.Message {
			t.Fatalf("canvas request did not return its expected diagnostic %q", test.Message)
		}
	}
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, httptest.NewRequest("POST", "/canvas/render", strings.NewReader(body)))
	if response.Code != 200 || validationCalls != 2 || response.Header().Get("Content-Type") != "image/svg+xml" ||
		response.Header().Get("Content-Disposition") != `attachment; filename="go-report.svg"` ||
		response.Header().Get("Content-Length") != strconv.Itoa(response.Body.Len()) ||
		!strings.Contains(response.Body.String(), `viewBox="0 0 22 14"`) || !strings.Contains(response.Body.String(), `transform="translate(2,3)"`) {
		t.Fatal("canvas route lost its binary response headers, document dimensions or validation")
	}
	t.Run("published_handler", func(t *testing.T) {
		reference := os.Getenv("MOLECULE_TEST_CANVAS_NODE_DIR")
		if reference == "" {
			t.Skip("requires the pinned TypeScript canvas package")
		}
		if !filepath.IsAbs(reference) {
			t.Fatal("use an absolute path for the pinned canvas package")
		}
		input, err := json.Marshal(append(cases, canvasHTTPCase{Body: body}))
		if err != nil {
			t.Fatal(err)
		}
		const program = `
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
const entry = join(process.argv[1],'node_modules','@molecule','api-canvas-render','dist','index.js');
const {createCanvasRenderHandler,renderPdf} = await import(pathToFileURL(entry));
const handler = createCanvasRenderHandler({filename:'go-report',validate(doc,options){
  if (doc.width!==22 || options.format!=='svg') throw new Error('unsupported document');
}});
for (const {Body,Message} of JSON.parse(readFileSync(0,'utf8'))) {
  const headers = new Map();
  let status, json, buffer;
  await handler({body:JSON.parse(Body)},{
    setHeader(name,value){headers.set(name.toLowerCase(),value)},
    setStatus(value){status=value},sendJson(value){json=value},sendBuffer(value){buffer=value},
  });
  if (Message) {
    assert.equal(status,400);
    assert.deepEqual(json,{error:Message});
  } else {
    assert.equal(status,200);
    assert.equal(headers.get('content-type'),'image/svg+xml');
    assert.equal(headers.get('content-disposition'),'attachment; filename="go-report.svg"');
    assert.equal(headers.get('content-length'),String(buffer.length));
    assert.match(buffer.toString(),/viewBox="0 0 22 14"/);
    assert.match(buffer.toString(),/transform="translate\(2,3\)"/);
  }
}
const pdf = renderPdf({width:80,height:64,background:'#e02020',layers:[{kind:'text',x:4,y:13,text:'go vector'}]},
  {format:'pdf',width:100,height:83.5});
assert.match(pdf.toString('latin1'),/^%PDF-1\.4\n/);
for (const expected of ['/MediaBox [0 0 100 83.5]','0.8784 0.1255 0.1255 rg','(canvas \\(1 layers\\)) Tj',
  '/Subtype /image#2Bsvg+xml','viewBox="0 0 80 64"','go vector']) {
  assert.ok(pdf.includes(expected));
}
`
		ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
		defer cancel()
		command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", program, reference)
		command.Env = []string{"PATH=" + os.Getenv("PATH")}
		command.Stdin = bytes.NewReader(input)
		if err := command.Run(); err != nil {
			t.Fatal("the pinned TypeScript canvas handler disagreed with the HTTP fixtures")
		}
	})
}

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

func TestCanvasSVGFractionalCoordinates(t *testing.T) {
	doc := Document{Width: 22.03125, Height: 16.123456, Layers: []Layer{{Kind: "group", X: .03125, Y: -.00001,
		Children: []Layer{{Kind: "rect", X: -.03125, Y: 2.500049, Width: 3, Height: 4}}}}}
	options := Options{Format: SVG, Width: 30.03125}
	result, err := New(Config{}).Render(t.Context(), doc, options)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{`width="30.0313"`, `height="16.1235"`, `viewBox="0 0 22.0313 16.1235"`,
		`transform="translate(0.0313,-0)"`, `x="-0.0313"`, `y="2.5"`}
	for _, expected := range want {
		if !bytes.Contains(result.Buffer, []byte(expected)) {
			t.Fatalf("SVG did not include the rounded coordinate %s", expected)
		}
	}
	t.Run("published-svg", func(t *testing.T) {
		reference := os.Getenv("MOLECULE_TEST_CANVAS_NODE_DIR")
		if reference == "" {
			t.Skip("requires the pinned TypeScript canvas package")
		}
		if !filepath.IsAbs(reference) {
			t.Fatal("use an absolute path for the pinned canvas package")
		}
		input, err := json.Marshal(map[string]any{"document": doc, "options": options})
		if err != nil {
			t.Fatal(err)
		}
		const script = `
import { readFileSync } from 'node:fs';
import { renderSvg } from '@molecule/api-canvas-render';
const { document, options } = JSON.parse(readFileSync(0,'utf8'));
process.stdout.write(renderSvg(document, options));
`
		ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
		defer cancel()
		command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", script)
		command.Dir = reference
		command.Env = []string{"PATH=" + os.Getenv("PATH")}
		command.Stdin = bytes.NewReader(input)
		published, err := command.Output()
		if err != nil {
			t.Fatal("the published canvas renderer could not render the fractional fixture")
		}
		for _, expected := range want {
			if !bytes.Contains(published, []byte(expected)) {
				t.Fatalf("the published SVG did not include the same fractional coordinate %s", expected)
			}
		}
	})
}

func TestCanvasPortablePDF(t *testing.T) {
	doc := Document{Width: 80, Height: 64, Background: "#e02020", Layers: []Layer{{Kind: "text", X: 4, Y: 13, Text: "go vector"}}}
	options := Options{Format: PDF, Width: 100, Height: 83.5}
	rendered, err := New(Config{}).Render(t.Context(), doc, options)
	if err != nil || rendered.ContentType != "application/pdf" || rendered.Extension != "pdf" || !bytes.HasPrefix(rendered.Buffer, []byte("%PDF-1.4\n")) {
		t.Fatal("the canvas did not render a portable PDF without a browser provider")
	}
	for _, item := range []string{`/MediaBox [0 0 100 83.5]`, `0.8784 0.1255 0.1255 rg`, `(canvas \(1 layers\)) Tj`, `/Subtype /image#2Bsvg+xml`, `viewBox="0 0 80 64"`, "go vector"} {
		if !bytes.Contains(rendered.Buffer, []byte(item)) {
			t.Fatalf("the portable PDF did not preserve %q", item)
		}
	}
	parser, err := pdfkit.New(pdfkit.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if pages, err := parser.PageCount(t.Context(), rendered.Buffer); err != nil || pages != 1 {
		t.Fatal("a PDF reader could not open the portable canvas page")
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
	r, g, b, _ := output.At(20, 20).RGBA()
	if r < 0xc000 || g > 0x4000 || b > 0x4000 {
		t.Fatal("the rectangle was missing from the rasterized canvas")
	}
	bitmap, err = app.Render(ctx, doc, Options{Format: PNG, Width: 160, Height: 64})
	if err != nil {
		t.Fatal("Chromium did not render the stretched canvas")
	}
	output, err = png.Decode(bytes.NewReader(bitmap.Buffer))
	if err != nil || output.Bounds().Dx() != 160 || output.Bounds().Dy() != 64 {
		t.Fatal("stretched canvas did not use the requested dimensions")
	}
	r, g, b, _ = output.At(26, 20).RGBA()
	if r < 0xc000 || g > 0x4000 || b > 0x4000 {
		t.Fatal("the raster canvas did not stretch independently along each axis")
	}
	for _, size := range []struct {
		options       Options
		width, height int
	}{
		{Options{Format: PNG, DPI: .5}, 40, 32},
		{Options{Format: PNG, Width: 3.6, Height: 7.2, DPI: .5}, 2, 4},
		{Options{Format: PNG, Width: 20.3, Height: 18.4, DPI: 2.6}, 53, 48},
	} {
		bitmap, err := app.Render(ctx, doc, size.options)
		if err != nil {
			t.Fatalf("Chromium did not render %d by %d: %v", size.width, size.height, err)
		}
		output, err := png.Decode(bytes.NewReader(bitmap.Buffer))
		if err != nil || output.Bounds().Dx() != size.width || output.Bounds().Dy() != size.height {
			t.Fatalf("the raster did not round the requested size to %d by %d", size.width, size.height)
		}
	}
	transparent := doc
	transparent.Background = ""
	bitmap, err = app.Render(ctx, transparent, Options{Format: PNG})
	if err != nil {
		t.Fatal("Chromium could not render a transparent canvas")
	}
	output, err = png.Decode(bytes.NewReader(bitmap.Buffer))
	if err != nil {
		t.Fatal("the transparent canvas did not return PNG bytes")
	}
	if _, _, _, alpha := output.At(0, 0).RGBA(); alpha != 0 {
		t.Fatal("the omitted background should leave empty pixels fully transparent")
	}
	printed, err := app.Render(ctx, doc, Options{Format: PDF})
	if err != nil || printed.ContentType != "application/pdf" {
		t.Fatalf("Chromium did not print a canvas PDF: %v", err)
	}
	if pages, err := documents.PageCount(ctx, printed.Buffer); err != nil || pages != 1 {
		t.Fatalf("the canvas PDF was not a one-page print: %v", err)
	}
}

func TestCanvasChromiumMatchesPublishedRaster(t *testing.T) {
	bin := os.Getenv("MOLECULE_TEST_CHROMIUM_EXECUTABLE")
	reference := os.Getenv("MOLECULE_TEST_CANVAS_NODE_DIR")
	if bin == "" || reference == "" {
		t.Skip("requires Chromium and the pinned TypeScript canvas package")
	}
	provider, err := chromeshot.New(chromeshot.Config{Executable: bin, Timeout: 20 * time.Second,
		DisableSandbox: os.Getenv("MOLECULE_TEST_CHROMIUM_NO_SANDBOX") == "1"})
	if err != nil {
		t.Fatal(err)
	}
	frame := image.NewNRGBA(image.Rect(0, 0, 2, 2))
	for y := range 2 {
		for x := range 2 {
			frame.SetNRGBA(x, y, color.NRGBA{G: 255, B: 255, A: 255})
		}
	}
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, frame); err != nil {
		t.Fatal(err)
	}
	inherited, override, opaque := .25, .75, 1.0
	doc := Document{Width: 96, Height: 64, Background: "rgba(15, 30, 45, 0.25)", Layers: []Layer{
		{Kind: "group", Opacity: &inherited, Children: []Layer{
			{Kind: "rect", X: 4, Y: 4, Width: 10, Height: 10, Fill: "#ff0000"},
			{Kind: "rect", X: 13, Y: 4, Width: 10, Height: 10, Fill: "#00ff00", Opacity: &override},
			{Kind: "rect", X: 18, Y: 4, Width: 10, Height: 10, Fill: "#0000ff", Opacity: &opaque},
		}},
		{Kind: "rect", X: 4, Y: 16, Width: 20, Height: 20, Radius: 9, Fill: "#ff00ff"},
		{Kind: "image", X: 29, Y: 3, Width: 16, Height: 4, Buffer: encoded.Bytes()},
	}}
	options := Options{Format: PNG}
	actual, err := New(Config{Screenshots: provider}).Render(t.Context(), doc, options)
	if err != nil {
		t.Fatal(err)
	}
	input, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	const program = `
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
const {renderPng} = await import(pathToFileURL(join(process.argv[1], 'node_modules/@molecule/api-canvas-render/dist/index.js')));
const doc = JSON.parse(readFileSync(0, 'utf8'));
for (const layer of doc.layers) {
  if (layer.kind === 'image') layer.buffer = Buffer.from(layer.buffer, 'base64');
}
process.stdout.write(await renderPng(doc, { format: 'png' }));
`
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", program, reference)
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	command.Stdin = bytes.NewReader(input)
	expected, err := command.Output()
	if err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			t.Fatalf("the pinned TypeScript renderer failed: %s", exit.Stderr)
		}
		t.Fatal(err)
	}
	want, err := png.Decode(bytes.NewReader(expected))
	if err != nil {
		t.Fatal(err)
	}
	got, err := png.Decode(bytes.NewReader(actual.Buffer))
	if err != nil || got.Bounds() != want.Bounds() {
		t.Fatal("Go and the pinned TypeScript renderer did not produce identical PNG dimensions")
	}
	for _, pixel := range []struct {
		name string
		x, y int
	}{
		{"transparent background", 2, 2},
		{"inherited opacity", 10, 10},
		{"overridden opacity", 28, 10},
		{"explicitly opaque", 39, 10},
		{"beveled corner", 10, 36},
		{"rectangle interior", 18, 42},
		{"stretched image edge", 59, 8},
	} {
		t.Run(pixel.name, func(t *testing.T) {
			gr, gg, gb, ga := got.At(pixel.x, pixel.y).RGBA()
			wr, wg, wb, wa := want.At(pixel.x, pixel.y).RGBA()
			// Allow two units of 8-bit rounding in the premultiplied channels.
			for _, channels := range [][2]uint32{{gr, wr}, {gg, wg}, {gb, wb}, {ga, wa}} {
				if max(channels[0], channels[1])-min(channels[0], channels[1]) > 2*257 {
					t.Fatalf("pixel (%d, %d) differs: got (%d, %d, %d, %d), want (%d, %d, %d, %d)",
						pixel.x, pixel.y, gr, gg, gb, ga, wr, wg, wb, wa)
				}
			}
		})
	}
}
