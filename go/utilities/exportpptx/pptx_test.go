package exportpptx

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"io"
	"mime"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"strings"
	"testing"
)

func sampleDeck(t *testing.T) Deck {
	t.Helper()
	var imageBuffer bytes.Buffer
	picture := image.NewRGBA(image.Rect(0, 0, 2, 2))
	picture.Set(0, 0, color.RGBA{R: 100, B: 30, A: 255})
	if err := png.Encode(&imageBuffer, picture); err != nil {
		t.Fatal(err)
	}
	series := []Series{{Name: "East", Data: []Point{{Label: "Jan", Value: 3}, {Label: "Feb", Value: 4}}},
		{Name: "West", Data: []Point{{Label: "Jan", Value: 5}, {Label: "Feb", Value: 7}}}}
	radius := 0.2
	return Deck{Title: "Revenue & costs", Author: "Molecule", Company: "Go", Subject: "go-export", Slides: []Slide{
		{Layout: "standard", Notes: "Discussion & next steps\nQuestion period", Background: "#FDF4DA", Elements: []Element{
			{Kind: "text", Box: Box{X: 0.5, Y: 0.5, W: 8, H: 1}, Body: "Revenue & costs\nForecast", FontSize: 24, FontFace: "Arial", Bold: true, Align: "center"},
			{Kind: "shape", Box: Box{X: 0.5, Y: 2, W: 1, H: 1}, Shape: "roundedRect", RectRadius: &radius, Fill: "#0A8844", Line: "111122"},
			{Kind: "image", Box: Box{X: 2, Y: 2, W: 1, H: 1}, Data: "data:image/png;base64," + base64.StdEncoding.EncodeToString(imageBuffer.Bytes()), AltText: `Logo "2026"`},
			{Kind: "chart", Box: Box{X: 3.5, Y: 2, W: 6, H: 4}, Chart: "bar", Series: series, Title: "Revenue"},
		}}, {Layout: "widescreen", Elements: []Element{
			{Kind: "chart", Box: Box{X: 0.5, Y: 0.5, W: 4, H: 4}, Chart: "line", Series: series},
			{Kind: "chart", Box: Box{X: 5, Y: 0.5, W: 4, H: 4}, Chart: "pie", Series: series},
		}},
	}}
}

func unzip(t *testing.T, data []byte) map[string][]byte {
	t.Helper()
	archive, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		t.Fatal(err)
	}
	parts := make(map[string][]byte)
	for _, entry := range archive.File {
		reader, err := entry.Open()
		if err != nil {
			t.Fatal(err)
		}
		contents, err := io.ReadAll(reader)
		reader.Close()
		if err != nil {
			t.Fatal(err)
		}
		parts[entry.Name] = contents
	}
	for name, part := range parts {
		if strings.HasSuffix(name, ".xml") || strings.HasSuffix(name, ".rels") {
			var parsed struct {
				XMLName xml.Name
				Targets []struct {
					Path string `xml:"Target,attr"`
				} `xml:"Relationship"`
			}
			if err := xml.Unmarshal(part, &parsed); err != nil {
				t.Fatalf("%s: %v", name, err)
			}
			for _, entry := range parsed.Targets {
				target := path.Join(path.Dir(path.Dir(name)), entry.Path)
				if parts[target] == nil {
					t.Errorf("%s references missing part %s", name, target)
				}
			}
		}
	}
	return parts
}

func TestExportEditableSlidesAndCharts(t *testing.T) {
	result, err := Export(t.Context(), sampleDeck(t), Options{Filename: `  Revenue/2026:P3  `})
	if err != nil {
		t.Fatal(err)
	}
	if result.Filename != "Revenue 2026 P3.pptx" || result.ContentType != ContentType {
		t.Fatalf("unexpected metadata: %s, %s", result.Filename, result.ContentType)
	}
	parts := unzip(t, result.Buffer)
	for name, fragment := range map[string]string{
		"ppt/presentation.xml":            `cx="9144000"`,
		"ppt/slides/slide1.xml":           `Revenue &amp; costs`,
		"ppt/slides/slide2.xml":           `<p:graphicFrame>`,
		"ppt/notesSlides/notesSlide1.xml": `Question period`,
		"ppt/charts/chart1.xml":           `<c:barChart>`,
		"ppt/charts/chart2.xml":           `<c:lineChart>`,
		"ppt/charts/chart3.xml":           `<c:pieChart>`,
		"docProps/core.xml":               `Revenue &amp; costs`,
		"docProps/app.xml":                `<Company>Go</Company>`,
	} {
		if !bytes.Contains(parts[name], []byte(fragment)) {
			t.Errorf("%s lacks %s", name, fragment)
		}
	}
	if len(parts["ppt/media/image1.png"]) == 0 || bytes.Count(parts["ppt/charts/chart3.xml"], []byte(`<c:ser>`)) != 1 {
		t.Fatal("embedded image or pie series missing")
	}
	book := unzip(t, parts["ppt/embeddings/chart1.xlsx"])
	if !bytes.Contains(book["xl/worksheets/sheet1.xml"], []byte(`<c r="D3"><v>7</v></c>`)) {
		t.Fatal("editable chart values missing from workbook")
	}
}

func TestErrorsAndTrustedImageResolution(t *testing.T) {
	deck := sampleDeck(t)
	image := &deck.Slides[0].Elements[2]
	_, imageBytes, _ := strings.Cut(image.Data, ",")
	approved, err := base64.StdEncoding.DecodeString(imageBytes)
	if err != nil {
		t.Fatal(err)
	}
	image.Data, image.Src = "", "go-upload-2026.png"
	if _, err := Export(t.Context(), deck, Options{}); !errors.Is(err, ErrImage) {
		t.Fatalf("unapproved source: %v", err)
	}
	resolver := func(_ context.Context, src string, _ Element) ([]byte, error) {
		if src != "go-upload-2026.png" {
			t.Fatal("unexpected resolver source")
		}
		return approved, nil
	}
	if _, err := Export(t.Context(), deck, Options{ResolveImage: resolver}); err != nil {
		t.Fatal(err)
	}
	image.MIMEType = "image/jpeg"
	if _, err := Export(t.Context(), deck, Options{ResolveImage: resolver}); !errors.Is(err, ErrImage) {
		t.Fatalf("incorrect image MIME: %v", err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := Export(ctx, deck, Options{}); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled export: %v", err)
	}
}

func TestLegacyAndResolvedImageDataURIs(t *testing.T) {
	deck := sampleDeck(t)
	element := &deck.Slides[0].Elements[2]
	dataURI := element.Data
	original, err := Export(t.Context(), deck, Options{})
	if err != nil {
		t.Fatal(err)
	}
	element.Data = strings.TrimPrefix(dataURI, "data:")
	bare, err := Export(t.Context(), deck, Options{})
	if err != nil || !bytes.Equal(bare.Buffer, original.Buffer) {
		t.Fatalf("bare image data did not preserve the exported presentation: %v", err)
	}
	element.Data, element.Src = "", "go-approved-upload"
	for _, encoded := range []string{dataURI, strings.TrimPrefix(dataURI, "data:")} {
		settings := HandlerOptions{ResolveImage: func(_ context.Context, src string, _ Element) ([]byte, error) {
			if src != element.Src {
				t.Fatal("the resolver received an unexpected image source")
			}
			return []byte(encoded), nil
		}}
		payload, err := json.Marshal(deck)
		if err != nil {
			t.Fatal(err)
		}
		request := httptest.NewRequestWithContext(t.Context(), http.MethodPost, "/export/pptx", bytes.NewReader(payload))
		response := httptest.NewRecorder()
		Handler(settings).ServeHTTP(response, request)
		if response.Code != http.StatusOK || !bytes.Equal(response.Body.Bytes(), original.Buffer) {
			t.Fatalf("approved image data URI did not preserve the exported presentation, status %d", response.Code)
		}
	}
	unapproved := func(context.Context, string, Element) ([]byte, error) {
		return []byte(strings.Replace(dataURI, "image/png", "image/jpeg", 1)), nil
	}
	if _, err := Export(t.Context(), deck, Options{ResolveImage: unapproved}); !errors.Is(err, ErrImage) {
		t.Fatal("a resolver returned an image whose bytes disagreed with its declared format")
	}
}

func TestHTTPContract(t *testing.T) {
	server := httptest.NewServer(Handler(HandlerOptions{Validate: func(_ context.Context, deck Deck, options Options) error {
		if deck.Title == "blocked" {
			return errors.New("go-quota")
		}
		return nil
	}}))
	defer server.Close()
	for _, test := range []struct {
		name, request, message string
		status                 int
	}{
		{"bare", `{"slides": []}`, "deck.pptx", 200},
		{"envelope", `{"deck":{"slides":[{}]},"options":{"filename":"Go tests"}}`, "Go tests.pptx", 200},
		{"non-record", `[]`, "Request body must be a JSON object", 400},
		{"missing deck slides", `{"deck":{}}`, "deck.slides must be an array", 400},
		{"missing slides before invalid options", `{"deck":{},"options":{"filename":1}}`, "deck.slides must be an array", 400},
		{"null text option", `{"slides":[{"elements":[{"kind":"text","x":1,"y":1,"w":2,"h":2,"body":"go-slides","bold":null}]}]}`, "malformed slide or element", 400},
		{"null image source", `{"slides":[{"elements":[{"kind":"image","x":1,"y":1,"w":2,"h":2,"src":null}]}]}`, "malformed slide or element", 400},
		{"invalid chart kind", `{"slides":[{"elements":[{"kind":"chart","x":1,"y":1,"w":2,"h":2,"chart":"scatter","series":[]}]}]}`, "malformed slide or element", 400},
		{"external image", `{"slides":[{"elements":[{"kind":"image","src":"go-unapproved","x":1,"y":1,"w":2,"h":2}]}]}`, "must carry their bytes", 400},
		{"validator", `{"title":"blocked","slides":[]}`, "go-quota", 400},
	} {
		t.Run(test.name, func(t *testing.T) {
			response, err := server.Client().Post(server.URL+"/export/pptx", "application/json", strings.NewReader(test.request))
			if err != nil {
				t.Fatal(err)
			}
			defer response.Body.Close()
			body, err := io.ReadAll(response.Body)
			if response.StatusCode != test.status || err != nil {
				t.Fatalf("HTTP status %d, read error %v", response.StatusCode, err)
			}
			if test.status == 200 {
				kind, params, err := mime.ParseMediaType(response.Header.Get("Content-Disposition"))
				if err != nil || kind != "attachment" || params["filename"] != test.message || response.Header.Get("Content-Type") != ContentType || response.ContentLength != int64(len(body)) {
					t.Fatal("invalid download headers")
				}
				unzip(t, body)
			} else if !strings.Contains(string(body), test.message) || response.Header.Get("Content-Type") != "application/json" {
				t.Fatalf("unexpected error body: %s", body)
			}
		})
	}
}

func TestOfficeLive(t *testing.T) {
	executable := os.Getenv("MOLECULE_TEST_LIBREOFFICE")
	if executable == "" {
		t.Skip("MOLECULE_TEST_LIBREOFFICE is not configured")
	}
	result, err := Export(t.Context(), sampleDeck(t), Options{})
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	source := filepath.Join(dir, "go-slides.pptx")
	if err := os.WriteFile(source, result.Buffer, 0600); err != nil {
		t.Fatal(err)
	}
	command := exec.CommandContext(t.Context(), executable, fmt.Sprintf("-env:UserInstallation=file://%s/profile", dir), "--headless", "--convert-to", "pdf", "--outdir", dir, source)
	if output, err := command.CombinedOutput(); err != nil {
		t.Fatalf("LibreOffice export failed: %v\n%s", err, output)
	}
	pdf, err := os.ReadFile(filepath.Join(dir, "go-slides.pdf"))
	if err != nil || !bytes.HasPrefix(pdf, []byte("%PDF-")) || !bytes.Contains(pdf, []byte("/Count 2")) {
		t.Fatalf("LibreOffice did not render both slides: %v", err)
	}
}
