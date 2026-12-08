package pdfkit_test

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/documenttext/pdfjs"
	"github.com/molecule-dev/molecule/go/bonds/pdf/pdfkit"
	"github.com/molecule-dev/molecule/go/core/documenttext"
	"github.com/molecule-dev/molecule/go/core/pdf"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestNativePDFContract(t *testing.T) {
	ctx := t.Context()
	var registry bond.Registry
	if _, err := pdf.FromHTML(ctx, &registry, "", nil); !errors.Is(err, pdf.ErrUnbonded) {
		t.Fatalf("unbonded error = %v", err)
	}
	provider, err := pdfkit.New(pdfkit.Config{TemplateOpenDelimiter: "[[", TemplateCloseDelimiter: "]]"})
	if err != nil {
		t.Fatal(err)
	}
	if err := pdf.SetProvider(&registry, provider); err != nil || !pdf.HasProvider(&registry) {
		t.Fatalf("bind PDF provider: %v", err)
	}
	first, err := pdf.FromHTML(ctx, &registry, "<h1>First page</h1><script>unprinted</script><ol><li>One</li><li>Two</li></ol>",
		&pdf.Options{Format: pdf.Letter, Landscape: true, Margin: &pdf.Margin{Top: "0.5in", Left: "36pt"}})
	if err != nil {
		t.Fatal(err)
	}
	second, err := pdf.FromTemplate(ctx, &registry, "<h2>[[ report.title ]]</h2><p>[[ absent ]]Second &amp; last</p>",
		map[string]any{"report": map[string]any{"title": "Records <2026>"}}, nil)
	if err != nil {
		t.Fatal(err)
	}
	merged, err := pdf.Merge(ctx, &registry, [][]byte{first, second})
	if err != nil {
		t.Fatal(err)
	}
	if n, err := pdf.PageCount(ctx, &registry, merged); err != nil || n != 2 {
		t.Fatalf("merged page count = %d, %v", n, err)
	}
	if metadata, err := pdf.GetMetadata(ctx, &registry, first); err != nil || metadata.PageCount != 1 || metadata.CreationDate == nil {
		t.Fatalf("PDF metadata = %+v, %v", metadata, err)
	}
	reader, err := pdfjs.New(pdfjs.Config{})
	if err != nil {
		t.Fatal(err)
	}
	content, err := reader.Extract(ctx, documenttext.Input{Data: merged}, documenttext.Options{})
	if err != nil || len(content.Pages) != 2 || !strings.Contains(content.Pages[0].Text, "First page") ||
		strings.Contains(content.Pages[0].Text, "unprinted") || !strings.Contains(content.Pages[1].Text, "Records <2026>") ||
		!strings.Contains(content.Pages[1].Text, "Second & last") {
		t.Fatalf("merged plaintext = %+v, %v", content, err)
	}
	if _, err := pdf.ToImages(ctx, &registry, first, nil); !errors.Is(err, pdf.ErrUnsupported) {
		t.Fatalf("image export error = %v", err)
	}
	if _, err := pdf.Merge(ctx, &registry, [][]byte{first, []byte("invalid")}); !errors.Is(err, pdf.ErrDocument) {
		t.Fatalf("invalid PDF merge error = %v", err)
	}
	if _, err := pdf.FromHTML(ctx, &registry, "x", &pdf.Options{HeaderTemplate: "<p>Unsupported</p>"}); !errors.Is(err, pdf.ErrUnsupported) {
		t.Fatalf("unsupported layout error = %v", err)
	}
	zero := 0.0
	if unstamped, err := pdf.AddWatermark(ctx, &registry, first, "PRIVATE", &pdf.WatermarkOptions{Opacity: &zero}); err != nil || !bytes.Equal(unstamped, first) {
		t.Fatalf("transparent watermark altered the PDF: %v", err)
	}
	stamped, err := pdf.AddWatermark(ctx, &registry, merged, "GO PRIVATE", &pdf.WatermarkOptions{Color: "rgba(100, 50, 25, 0.65)"})
	if err != nil || bytes.Equal(stamped, merged) {
		t.Fatalf("watermark result length = %d, %v", len(stamped), err)
	}
	if n, err := pdf.PageCount(ctx, &registry, stamped); err != nil || n != 2 {
		t.Fatalf("watermarked page count = %d, %v", n, err)
	}
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := pdf.Merge(cancelled, &registry, [][]byte{first, second}); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled merge error = %v", err)
	}
}

func TestNativePDFPopplerLive(t *testing.T) {
	convert, err := exec.LookPath("pdftotext")
	if err != nil {
		if os.Getenv("MOLECULE_TEST_POPPLER") != "" {
			t.Fatal("pdftotext is required for the live PDF check")
		}
		t.Skip("pdftotext is unavailable")
	}
	ctx := t.Context()
	provider, err := pdfkit.New(pdfkit.Config{})
	if err != nil {
		t.Fatal(err)
	}
	first, err := provider.FromHTML(ctx, "<h1>Visible first page</h1>", nil)
	if err != nil {
		t.Fatal(err)
	}
	second, err := provider.FromHTML(ctx, "<h1>Visible second page</h1>", nil)
	if err != nil {
		t.Fatal(err)
	}
	merged, err := provider.Merge(ctx, [][]byte{first, second})
	if err != nil {
		t.Fatal(err)
	}
	rotation, opacity := 0.0, 0.75
	document, err := provider.AddWatermark(ctx, merged, "MOLECULE DRAFT", &pdf.WatermarkOptions{Color: "#303030", Rotation: &rotation, Opacity: &opacity})
	if err != nil {
		t.Fatal(err)
	}
	command := exec.CommandContext(ctx, convert, "-layout", "-", "-")
	command.Stdin = bytes.NewReader(document)
	text, err := command.Output()
	if err != nil || !bytes.Contains(text, []byte("Visible first page")) || !bytes.Contains(text, []byte("Visible second page")) ||
		bytes.Count(text, []byte("MOLECULE DRAFT")) != 2 {
		t.Fatalf("Poppler read %q, %v", text, err)
	}
}
