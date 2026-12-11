package pdfkit_test

import (
	"bytes"
	"context"
	"image/png"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/pdf/pdfkit"
	"github.com/molecule-dev/molecule/go/core/pdf"
)

func TestPublishedPDFKitDocumentsInteroperate(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_PDFKIT_NODE_DIR")
	if fixture == "" {
		t.Skip("requires the pinned TypeScript PDFKit provider")
	}
	if !filepath.IsAbs(fixture) {
		t.Fatal("use an absolute path for the pinned PDFKit provider")
	}
	pdftotext, err := exec.LookPath("pdftotext")
	if err != nil {
		t.Fatal("Poppler text extraction is required for the PDFKit comparison")
	}
	pdftoppm, err := exec.LookPath("pdftoppm")
	if err != nil {
		t.Fatal("Poppler rasterization is required for the PDFKit comparison")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	provider, err := pdfkit.New(pdfkit.Config{TemplateOpenDelimiter: "[[", TemplateCloseDelimiter: "]]"})
	if err != nil {
		t.Fatal(err)
	}
	directory := t.TempDir()
	first, err := provider.FromHTML(ctx, "<h1>go-native-page</h1><ol><li>go-nested <b>text</b></li></ol>",
		&pdf.Options{Format: pdf.Letter, Landscape: true, Margin: &pdf.Margin{Top: "36pt"}})
	if err != nil || os.WriteFile(filepath.Join(directory, "go-native.pdf"), first, 0600) != nil {
		t.Fatal("could not write the native PDF fixture")
	}
	const reference = `
import assert from 'node:assert/strict'
import {readFile, writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {createProvider} from '@molecule/api-pdf-pdfkit'
const dir = process.argv[1];
const pdf = createProvider({templateOpenDelimiter:'[[',templateCloseDelimiter:']]'});
const native = await readFile(join(dir,'go-native.pdf'));
assert.equal(await pdf.getPageCount(native),1);
assert.ok((await pdf.getMetadata(native)).creationDate instanceof Date);
const published = await pdf.fromTemplate('<h2>[[report.title]]</h2><p>[[missing]]go-before &amp; go-after</p>',
  {report:{title:'go-pdf-page'}},{width:'4in',height:'6in',margin:{top:'24pt',left:'24pt'}});
const merged = await pdf.merge([native,published]);
assert.equal(await pdf.getPageCount(merged),2);
const marked = await pdf.addWatermark(merged,'go-shared-watermark',{rotation:0,fontSize:16,opacity:0.8,color:'#333333'});
await writeFile(join(dir,'go-published.pdf'),published,{mode:0o600});
await writeFile(join(dir,'go-published-marked.pdf'),marked,{mode:0o600});
const blank = await pdf.merge([]);
assert.equal(await pdf.getPageCount(blank),1);
await writeFile(join(dir,'go-published-blank.pdf'),blank,{mode:0o600});
`
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", reference, directory)
	command.Dir = fixture
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	if err := command.Run(); err != nil {
		t.Fatal("the published PDFKit provider could not read and edit the native PDF")
	}
	load := func(name string) []byte {
		t.Helper()
		data, err := os.ReadFile(filepath.Join(directory, name))
		if err != nil {
			t.Fatal("could not read the published PDF fixture")
		}
		return data
	}
	published := load("go-published.pdf")
	merged, err := provider.Merge(ctx, [][]byte{first, published})
	if err != nil {
		t.Fatal("the Go provider could not merge the published PDF")
	}
	rotation, fontSize, opacity := 0.0, 16.0, 0.8
	marked, err := provider.AddWatermark(ctx, merged, "go-shared-watermark", &pdf.WatermarkOptions{
		Rotation: &rotation, FontSize: &fontSize, Opacity: &opacity, Color: "#333333",
	})
	if err != nil {
		t.Fatal("the Go provider could not watermark the mixed document")
	}
	for _, document := range [][]byte{marked, load("go-published-marked.pdf")} {
		if count, err := provider.PageCount(ctx, document); err != nil || count != 2 {
			t.Fatal("the mixed watermarked document did not preserve both pages")
		}
		convert := exec.CommandContext(ctx, pdftotext, "-layout", "-", "-")
		convert.Stdin = bytes.NewReader(document)
		body, err := convert.Output()
		if err != nil || bytes.Count(body, []byte("go-shared-watermark")) != 2 {
			t.Fatal("Poppler did not find the shared watermark on both pages")
		}
		for _, text := range []string{"go-native-page", "go-nested text", "go-pdf-page", "go-before & go-after"} {
			if !bytes.Contains(body, []byte(text)) {
				t.Fatalf("the merged PDF omitted %q", text)
			}
		}
		for _, page := range []struct {
			number        string
			width, height int
		}{{"1", 792, 612}, {"2", 288, 432}} {
			raster := exec.CommandContext(ctx, pdftoppm, "-f", page.number, "-l", page.number, "-r", "72", "-singlefile", "-png", "-")
			raster.Stdin = bytes.NewReader(document)
			image, err := raster.Output()
			if err != nil {
				t.Fatal("Poppler could not rasterize the mixed document")
			}
			size, err := png.DecodeConfig(bytes.NewReader(image))
			if err != nil || size.Width != page.width || size.Height != page.height {
				t.Fatal("a cross-runtime edit changed the PDF's page dimensions")
			}
		}
	}
	blank, err := provider.Merge(ctx, nil)
	if err != nil {
		t.Fatal("the Go provider did not return a blank document for an empty merge")
	}
	for _, document := range [][]byte{blank, load("go-published-blank.pdf")} {
		if count, err := provider.PageCount(ctx, document); err != nil || count != 1 {
			t.Fatal("an empty merge did not return one blank page")
		}
	}
}
