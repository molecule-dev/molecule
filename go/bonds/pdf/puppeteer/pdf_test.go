//go:build !js

package puppeteer_test

import (
	"bytes"
	"image/png"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/pdf/puppeteer"
	"github.com/molecule-dev/molecule/go/core/pdf"
)

func TestChromiumPopplerPDFLive(t *testing.T) {
	executable := os.Getenv("MOLECULE_TEST_CHROMIUM_EXECUTABLE")
	if executable == "" {
		t.Skip("set MOLECULE_TEST_CHROMIUM_EXECUTABLE to run the real Chromium PDF fixture")
	}
	poppler, err := exec.LookPath("pdftoppm")
	if err != nil {
		t.Fatal("pdftoppm is required for the live Chromium PDF fixture")
	}
	textPath, err := exec.LookPath("pdftotext")
	if err != nil {
		t.Fatal("pdftotext is required for the live Chromium PDF fixture")
	}
	ctx := t.Context()
	provider, err := puppeteer.New(puppeteer.Config{
		Browser: puppeteer.BrowserConfig{
			Executable: executable, Timeout: 20 * time.Second, DisableSandbox: os.Getenv("MOLECULE_TEST_CHROMIUM_NO_SANDBOX") == "1",
		}, PopplerPath: poppler, TemplateOpenDelimiter: "[[", TemplateCloseDelimiter: "]]",
	})
	if err != nil {
		t.Fatal(err)
	}
	const body = `<!doctype html><title>go-browser PDF fixture</title><style>
body{font-family:sans-serif} .next{break-before:page}.blue{color:white;background:rgb(30,90,170)}</style>
<main class="blue"><h1>go-first-page</h1><p>[[person.name]]</p></main><main class="next"><h1>go-second-page</h1></main>`
	options := &pdf.Options{
		Width: "6in", Height: "8in", Margin: &pdf.Margin{Top: ".45in", Right: ".25in", Bottom: ".45in", Left: ".25in"}, PrintBackground: true,
		HeaderTemplate: `<span style="font-size:9px">go-header</span>`, FooterTemplate: `<span style="font-size:9px">go-footer</span>`,
	}
	data, err := provider.FromTemplate(ctx, body, map[string]any{"person": map[string]any{"name": "<img> go-literal-value"}}, options)
	if err != nil {
		t.Fatal(err)
	}
	meta, err := provider.GetMetadata(ctx, data)
	if err != nil || meta.PageCount != 2 || meta.Title != "go-browser PDF fixture" {
		t.Fatalf("Chromium PDF metadata = %#v, %v", meta, err)
	}
	extractText := func(document []byte) string {
		t.Helper()
		command := exec.CommandContext(ctx, textPath, "-", "-")
		command.Stdin = bytes.NewReader(document)
		text, err := command.Output()
		if err != nil {
			t.Fatal("Poppler could not extract the generated document's text")
		}
		return string(text)
	}
	printed := extractText(data)
	for _, expected := range []string{"go-first-page", "go-second-page", "go-header", "go-footer", "<img> go-literal-value"} {
		if !strings.Contains(printed, expected) {
			t.Fatalf("Chromium PDF omitted %q", expected)
		}
	}
	selected := *options
	selected.PageRanges = "2"
	onesheet, err := provider.FromHTML(ctx, body, &selected)
	if err != nil {
		t.Fatal(err)
	}
	if count, err := provider.PageCount(ctx, onesheet); err != nil || count != 1 || strings.Contains(extractText(onesheet), "go-first-page") {
		t.Fatalf("page range did not select the second page, %d %v", count, err)
	}
	merged, err := provider.Merge(ctx, [][]byte{data, onesheet})
	if err != nil {
		t.Fatal(err)
	}
	if count, err := provider.PageCount(ctx, merged); err != nil || count != 3 {
		t.Fatalf("merged real PDF page count = %d, %v", count, err)
	}
	rotation, font, opacity := 0.0, 24.0, 0.75
	marked, err := provider.AddWatermark(ctx, onesheet, "go-visible-watermark", &pdf.WatermarkOptions{
		Rotation: &rotation, FontSize: &font, Opacity: &opacity, Color: "#000000",
	})
	if err != nil || !strings.Contains(extractText(marked), "go-visible-watermark") {
		t.Fatalf("watermark missing from real PDF, %v", err)
	}
	images, err := provider.ToImages(ctx, data, &pdf.RenderOptions{DPI: 72, Pages: []int{2, 99, 1}})
	if err != nil || len(images) != 2 {
		t.Fatalf("selected raster pages = %d, %v", len(images), err)
	}
	for _, image := range images {
		actual, err := png.DecodeConfig(bytes.NewReader(image))
		if err != nil || actual.Width != 432 || actual.Height != 576 {
			t.Fatalf("Poppler paper dimensions = %dx%d, %v", actual.Width, actual.Height, err)
		}
	}
}
