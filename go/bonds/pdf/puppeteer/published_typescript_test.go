//go:build !js

package puppeteer_test

import (
	"bytes"
	"context"
	"image"
	_ "image/jpeg"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/pdf/puppeteer"
	"github.com/molecule-dev/molecule/go/core/pdf"
)

func TestChromiumPDFMatchesPublishedProvider(t *testing.T) {
	fixture, executable := os.Getenv("MOLECULE_TEST_PUPPETEER_PDF_NODE_DIR"), os.Getenv("MOLECULE_TEST_CHROMIUM_EXECUTABLE")
	if fixture == "" || executable == "" {
		t.Skip("requires the published TypeScript Puppeteer provider, Chromium, and Poppler")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 55*time.Second)
	defer cancel()
	noSandbox := os.Getenv("MOLECULE_TEST_CHROMIUM_NO_SANDBOX") == "1"
	provider, err := puppeteer.New(puppeteer.Config{
		Browser:               puppeteer.BrowserConfig{Executable: executable, DisableSandbox: noSandbox},
		TemplateOpenDelimiter: "[[", TemplateCloseDelimiter: "]]",
	})
	if err != nil {
		t.Fatal(err)
	}
	const markup = `<!doctype html><title>go-parity PDF</title>
<style>.next{break-before:page}</style>
<main><h1>go-first-page</h1><p>[[person.name]]</p>
<p>[[items.0.name]] | [[items.length]] | [[items.0]] | [[labels]]</p></main>
<main class="next"><h1>go-second-page</h1></main>`
	const header = `<span style="font-size:10px">go-printed-header</span>`
	options := &pdf.Options{Format: pdf.Letter, Landscape: true, Margin: &pdf.Margin{Top: "0.5in"}, HeaderTemplate: header}
	native, err := provider.FromTemplate(ctx, markup, map[string]any{
		"person": map[string]any{"name": "<b>go-literal-value</b>"},
		"items":  []map[string]string{{"name": "go-item"}},
		"labels": []any{"go-label", nil, []int{1, 2}},
	}, options)
	if err != nil {
		t.Fatal(err)
	}
	directory := t.TempDir()
	if err := os.WriteFile(filepath.Join(directory, "native.pdf"), native, 0600); err != nil {
		t.Fatal("could not save the native PDF fixture")
	}
	const reference = `
import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {degrees,PDFDocument,rgb} from 'pdf-lib';
import {createProvider} from '@molecule/api-pdf-puppeteer';
const [directory,executablePath,disableSandbox,markup,headerTemplate] = process.argv.slice(1);
const pdf = createProvider({executablePath, reuseBrowser:false,
  launchArgs:disableSandbox==='true'?['--no-sandbox','--disable-setuid-sandbox']:[],
  templateOpenDelimiter:'[[',templateCloseDelimiter:']]'});
const save = (name,data) => writeFile(join(directory,name),data,{mode:0o600});
const options = {format:'Letter', landscape:true, margin:{top:'0.5in'},headerTemplate};
const native = await readFile(join(directory,'native.pdf'));
const published = await pdf.fromTemplate(markup,{
  person:{name:'<b>go-literal-value</b>'}, items:[{name:'go-item'}], labels:['go-label',null,[1,2]],
},options);
const page = await pdf.fromHTML(markup,{...options, pageRanges:'2'});
for(const document of [native,published]) {
  assert.equal(await pdf.getPageCount(document),2);
  const meta = await pdf.getMetadata(document);
  assert.equal(meta.title,'go-parity PDF');
  assert.ok(meta.creationDate instanceof Date);
  assert.ok(meta.modificationDate instanceof Date);
  const parsed = await PDFDocument.load(document);
  assert.deepEqual(parsed.getPage(0).getSize(),{width:792,height:612});
}
const mixed = await pdf.merge([native,page]);
assert.equal(await pdf.getPageCount(mixed),3);
const marked = await pdf.addWatermark(mixed,'go-shared-watermark',{rotation:0,fontSize:20,color:'#333333',opacity:0.8});
await Promise.all([save('published.pdf',published),save('published-page.pdf',page),save('published-marked.pdf',marked)]);
const raster = await PDFDocument.create();
const cropped = raster.addPage([300,400]);
cropped.setCropBox(40,50,160,240);
cropped.setRotation(degrees(90));
cropped.drawRectangle({x:40,y:50,width:160,height:240,color:rgb(0.9,0.1,0.1)});
const standard = raster.addPage([320,170]);
standard.drawRectangle({x:0,y:0,width:320,height:170,color:rgb(0.1,0.1,0.9)});
const bytes = Buffer.from(await raster.save());
await save('raster.pdf',bytes);
for (const format of ['png','jpeg']) {
  const images = await pdf.toImages(bytes,{dpi:72,quality:85,format,pages:[2,99,1,0,2]});
  assert.equal(images.length,3);
  await Promise.all(images.map((value,index)=>save('published-'+format+'-'+index,value)));
}
`
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", reference,
		directory, executable, strconv.FormatBool(noSandbox), markup, header)
	command.Dir = fixture
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "TMPDIR=" + directory}
	if output, err := command.CombinedOutput(); err != nil {
		t.Fatalf("published Puppeteer PDF fixture failed: %v\n%s", err, output)
	}
	load := func(name string) []byte {
		t.Helper()
		contents, err := os.ReadFile(filepath.Join(directory, name))
		if err != nil {
			t.Fatal("could not read the published PDF fixture")
		}
		return contents
	}
	checkText := func(document []byte, want ...string) string {
		t.Helper()
		command := exec.CommandContext(ctx, "pdftotext", "-", "-")
		command.Stdin = bytes.NewReader(document)
		contents, err := command.Output()
		if err != nil {
			t.Fatal("Poppler could not read the PDF")
		}
		text := string(contents)
		for _, part := range want {
			if !strings.Contains(text, part) {
				t.Fatalf("PDF text omitted %q", part)
			}
		}
		return text
	}
	published := load("published.pdf")
	for _, document := range [][]byte{native, published} {
		meta, err := provider.GetMetadata(ctx, document)
		if err != nil || meta.PageCount != 2 || meta.Title != "go-parity PDF" || meta.CreationDate == nil || meta.ModificationDate == nil {
			t.Fatalf("PDF metadata = %#v, %v", meta, err)
		}
		checkText(document, "go-first-page", "go-second-page", "go-printed-header", "<b>go-literal-value</b>",
			"go-item | 1 | [object Object] | go-label,,1,2")
	}
	if count, err := provider.PageCount(ctx, load("published-page.pdf")); err != nil || count != 1 {
		t.Fatalf("published PDF range produced %d pages: %v", count, err)
	}
	merged, err := provider.Merge(ctx, [][]byte{published, load("published-page.pdf")})
	if err != nil {
		t.Fatal(err)
	}
	rotation, font, opacity := 0.0, 20.0, 0.8
	marked, err := provider.AddWatermark(ctx, merged, "go-shared-watermark", &pdf.WatermarkOptions{
		FontSize: &font, Rotation: &rotation, Opacity: &opacity, Color: "#333333",
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, document := range [][]byte{marked, load("published-marked.pdf")} {
		if count, err := provider.PageCount(ctx, document); err != nil || count != 3 {
			t.Fatalf("mixed PDF has %d pages: %v", count, err)
		}
		text := checkText(document, "go-first-page", "go-second-page", "go-printed-header", "<b>go-literal-value</b>")
		if strings.Count(text, "go-shared-watermark") != 3 || strings.Count(text, "go-second-page") != 2 {
			t.Fatal("the mixed PDF lost a page or watermark")
		}
	}
	for _, format := range []string{"png", "jpeg"} {
		images, err := provider.ToImages(ctx, load("raster.pdf"), &pdf.RenderOptions{
			Format: format, DPI: 72, Quality: 85, Pages: []int{2, 99, 1, 0, 2},
		})
		if err != nil || len(images) != 3 {
			t.Fatalf("native %s raster page count %d: %v", format, len(images), err)
		}
		for index, data := range images {
			actual, actualFormat, err := image.Decode(bytes.NewReader(data))
			if err != nil || actualFormat != format {
				t.Fatalf("could not decode native raster page: %v", err)
			}
			name := "published-" + format + "-" + strconv.Itoa(index)
			expected, _, err := image.Decode(bytes.NewReader(load(name)))
			if err != nil || actual.Bounds() != expected.Bounds() {
				t.Fatalf("raster page %d dimensions differ, native %v: %v", index, actual.Bounds(), err)
			}
			center := actual.Bounds().Max.Div(2)
			r, _, b, _ := actual.At(center.X, center.Y).RGBA()
			wantR, _, wantB, _ := expected.At(center.X, center.Y).RGBA()
			if (r > b) != (wantR > wantB) || (r > b) != (index == 1) {
				t.Fatalf("raster page %d has the wrong color or selection order", index)
			}
		}
	}
	blank, err := provider.FromHTML(ctx, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	if count, err := provider.PageCount(ctx, blank); err != nil || count != 1 {
		t.Fatalf("blank PDF page count = %d: %v", count, err)
	}
}
