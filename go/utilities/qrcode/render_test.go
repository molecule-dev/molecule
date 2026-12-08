package qrcode_test

import (
	"bytes"
	"encoding/base64"
	"encoding/xml"
	"errors"
	"image/color"
	"image/png"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/utilities/qrcode"
)

func TestMatrixAndDirectRendering(t *testing.T) {
	margin := 3
	const value = "go-direct-qr"
	matrix, err := qrcode.BuildMatrix(value, qrcode.Medium, &margin)
	if err != nil || matrix.ModuleCount() < 21 || matrix.Margin() != margin || !matrix.IsDark(0, 0) || matrix.IsDark(-1, 0) || matrix.IsDark(0, matrix.ModuleCount()) {
		t.Fatal("QR matrix lost its finder pattern, module bounds, or margin")
	}
	pattern := qrcode.BuildSVGPath(matrix)
	if !strings.HasPrefix(pattern, "M3 3h7v1h-7z") {
		t.Fatal("SVG path did not offset and combine the top finder run")
	}
	options := qrcode.Options{Size: 180, Margin: &margin, Foreground: "#abc", Background: "#fff"}
	image, err := qrcode.RenderSVG(matrix, options)
	combined, directErr := qrcode.Generate(value, options)
	if err != nil || directErr != nil || !bytes.Equal(image, combined.Data) || !bytes.Contains(image, []byte(pattern)) {
		t.Fatal("direct SVG renderer differs from combined generation")
	}
	options.Foreground = " AaB "
	options.Format = qrcode.PNG
	image, err = qrcode.RenderPNG(matrix, options)
	combined, directErr = qrcode.Generate(value, options)
	if err != nil || directErr != nil || !bytes.Equal(image, combined.Data) {
		t.Fatal("direct PNG renderer did not accept and render trimmed hex shorthand")
	}
	if colorValue, err := qrcode.ParseColor(" aabbcc "); err != nil || colorValue != (color.RGBA{R: 170, G: 187, B: 204, A: 255}) {
		t.Fatal("hex color conversion did not produce the expected opaque channels")
	}
	if _, err := qrcode.RenderPNG(qrcode.Matrix{}, options); err == nil {
		t.Fatal("uninitialized matrix was accepted by the PNG renderer")
	}
	if _, err := qrcode.RenderSVG(matrix, qrcode.Options{Foreground: `" go-invalid`}); err == nil {
		t.Fatal("unsafe SVG color was accepted by the direct renderer")
	}
}

func TestRenderFormats(t *testing.T) {
	const value = "go-ticket-701"
	pngResult, err := qrcode.Generate(value, qrcode.Options{Format: qrcode.PNG, Size: 128, Foreground: "#234567", Background: "#ddd"})
	if err != nil || pngResult.ContentType != qrcode.PNGContentType {
		t.Fatalf("could not generate PNG: %v", err)
	}
	picture, err := png.Decode(bytes.NewReader(pngResult.Data))
	if err != nil || picture.Bounds().Dx() != 128 || picture.Bounds().Dy() != 128 {
		t.Fatal("PNG did not decode at the requested size")
	}
	r, g, b, a := picture.At(0, 0).RGBA()
	if r != 0xdddd || g != 0xdddd || b != 0xdddd || a != 0xffff {
		t.Fatal("PNG did not preserve the specified quiet-zone color")
	}
	svg, err := qrcode.Generate(value, qrcode.Options{Foreground: "rgb(10, 20, 30)"})
	if err != nil || svg.ContentType != qrcode.SVGContentType {
		t.Fatalf("SVG generation failed: %v", err)
	}
	var document struct {
		XMLName xml.Name
		Width   int `xml:"width,attr"`
	}
	if err = xml.Unmarshal(svg.Data, &document); err != nil || document.XMLName.Local != "svg" || document.Width != 200 ||
		!bytes.Contains(svg.Data, []byte(`<path d="M`)) {
		t.Fatal("SVG document had an invalid shape")
	}
	inline, err := qrcode.Generate(value, qrcode.Options{Format: qrcode.DataURL, Foreground: "rgb(10, 20, 30)"})
	if err != nil || !strings.HasPrefix(string(inline.Data), "data:image/svg+xml;base64,") {
		t.Fatalf("SVG data URL generation failed: %v", err)
	}
	decoded, err := base64.StdEncoding.DecodeString(string(inline.Data)[len("data:image/svg+xml;base64,"):])
	if err != nil || !bytes.Equal(decoded, svg.Data) {
		t.Fatal("data URL did not contain the generated SVG")
	}
	for _, bad := range []qrcode.Options{
		{Format: qrcode.SVG, Foreground: `red" onload="bad`}, {Format: qrcode.SVG, Background: `url(https://example.test/)`},
		{Format: qrcode.PNG, Size: 4097}, {Format: qrcode.PNG, Background: "black"}, {ErrorCorrection: "X"},
	} {
		if _, err := qrcode.Generate(value, bad); err == nil {
			t.Fatal("invalid or unsafe QR options were accepted")
		}
	}
}

func TestQRHTTPContract(t *testing.T) {
	var value string
	mux := http.NewServeMux()
	mux.Handle("GET /qr/{value}", qrcode.Handler(qrcode.HandlerOptions{MaxSize: 128, Validate: func(_ *http.Request, input string) error {
		value = input
		if input == "forbidden" {
			return errors.New("fixture rejected")
		}
		return nil
	}}))
	for _, fixture := range []struct {
		path, contentType string
		status            int
	}{
		{"/qr/go%2Ftoken?size=128", "image/png", 200}, {"/qr/go%2Ftoken?format=svg&margin=0", "image/svg+xml", 200},
		{"/qr/go%2Ftoken?format=dataUrl", "text/plain; charset=utf-8", 200},
		{"/qr/go%2Ftoken?size=129", "application/json", 400}, {"/qr/forbidden", "application/json", 400},
	} {
		response := httptest.NewRecorder()
		mux.ServeHTTP(response, httptest.NewRequest("GET", fixture.path, nil))
		if response.Code != fixture.status || response.Header().Get("Content-Type") != fixture.contentType {
			t.Errorf("unexpected status or media type for %s", fixture.path)
		}
		if fixture.contentType == "image/png" && response.Header().Get("Content-Length") != strconv.Itoa(response.Body.Len()) {
			t.Fatal("PNG response did not supply its content length")
		}
		if strings.HasPrefix(fixture.path, "/qr/go") && value != "go/token" {
			t.Fatal("path parameter was not decoded exactly once")
		}
	}
}
