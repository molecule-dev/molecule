package tesseract

import (
	"bytes"
	"context"
	"encoding/json"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/ocr"
	"golang.org/x/image/font"
	"golang.org/x/image/font/gofont/gobold"
	"golang.org/x/image/font/opentype"
	"golang.org/x/image/math/fixed"
)

func TestPublishedTesseractWithSharedTrainedData(t *testing.T) {
	moduleDir, trainedData := os.Getenv("MOLECULE_TEST_TESSERACT_NODE_DIR"), os.Getenv("MOLECULE_TEST_TESSERACT_DATA_DIR")
	if moduleDir == "" || trainedData == "" {
		t.Skip("requires the pinned published OCR provider and local English traineddata")
	}
	if !filepath.IsAbs(moduleDir) || !filepath.IsAbs(trainedData) {
		t.Fatal("use absolute paths for the pinned OCR fixture")
	}
	provider, err := New(Config{TessdataDir: trainedData})
	if err != nil {
		t.Fatal("could not open native Tesseract with the fixture traineddata")
	}
	t.Cleanup(func() { _ = provider.Dispose() })
	input := crossRuntimePage(t)
	image := filepath.Join(t.TempDir(), "go-transcription.png")
	if err := os.WriteFile(image, input.Data, 0600); err != nil {
		t.Fatal("could not write the synthetic OCR image")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "-e", publishedTesseractOCR, image, trainedData, t.TempDir())
	command.Dir = moduleDir
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "LANG=C.UTF-8"}
	out, err := command.Output()
	if err != nil {
		t.Fatal("the published Tesseract provider could not use the local traineddata")
	}
	var reference ocr.Result
	if err := json.Unmarshal(out, &reference); err != nil || len(reference.Pages) != 1 || reference.Pages[0].Confidence == nil {
		t.Fatal("the published Tesseract provider did not return the expected page shape")
	}
	actual, err := provider.Recognize(ctx, input, ocr.Options{Language: "eng"})
	if err != nil || len(actual.Pages) != 1 || actual.Pages[0].PageNumber != reference.Pages[0].PageNumber ||
		actual.Pages[0].Text != actual.Text || actual.Text != reference.Text || actual.Pages[0].Confidence == nil {
		t.Fatalf("native and published OCR differed on the synthetic page: native %q, published %q (%v)", actual.Text, reference.Text, err)
	}
	if native, published := *actual.Pages[0].Confidence, *reference.Pages[0].Confidence; native != published {
		t.Fatalf("native OCR confidence %g differs from the published provider's %g", native, published)
	}
}

func crossRuntimePage(t *testing.T) ocr.Input {
	t.Helper()
	parsed, err := opentype.Parse(gobold.TTF)
	if err != nil {
		t.Fatal(err)
	}
	face, err := opentype.NewFace(parsed, &opentype.FaceOptions{Size: 48, DPI: 72})
	if err != nil {
		t.Fatal(err)
	}
	defer face.Close()
	picture := image.NewGray(image.Rect(0, 0, 710, 200))
	draw.Draw(picture, picture.Bounds(), image.White, image.Point{}, draw.Src)
	pen := font.Drawer{Dst: picture, Src: image.NewUniform(color.Black), Face: face, Dot: fixed.P(32, 70)}
	pen.DrawString("MOLECULE TEST")
	pen.Dot = fixed.P(32, 140)
	pen.DrawString("SAFETY CHECK")
	var wire bytes.Buffer
	if err := png.Encode(&wire, picture); err != nil {
		t.Fatal(err)
	}
	return ocr.Input{Data: wire.Bytes(), MIMEType: "image/png"}
}

const publishedTesseractOCR = `
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createProvider } from '@molecule/api-ocr-tesseract'
const [image, langPath, cachePath] = process.argv.slice(1)
const provider = createProvider({ language: 'eng', langPath, cachePath, gzip: false })
const input = { data: await readFile(image), mimeType: 'image/png' }
try {
  await assert.rejects(provider.recognize(input, { language: '..' }), /Invalid Tesseract language code/)
  const first = await provider.recognize(input)
  await provider.dispose()
  assert.deepEqual(await provider.recognize(input, { language: 'eng' }), first)
  process.stdout.write(JSON.stringify(first))
} finally {
  await provider.dispose()
}
`
