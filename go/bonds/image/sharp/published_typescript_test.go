package sharp_test

import (
	"bytes"
	"context"
	"errors"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/image/sharp"
	bondimage "github.com/molecule-dev/molecule/go/core/image"
)

func TestPublishedSharpRasterAndOrientation(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_SHARP_NODE_DIR")
	if fixture == "" {
		t.Skip("requires the pinned TypeScript Sharp provider")
	}
	if !filepath.IsAbs(fixture) {
		t.Fatal("use an absolute path for the published Sharp provider")
	}
	compression := 3
	provider, err := sharp.New(sharp.Config{DefaultPNGCompression: &compression, Progressive: true})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	art := image.NewNRGBA(image.Rect(0, 0, 6, 4))
	for y := range 4 {
		for x := range 6 {
			art.SetNRGBA(x, y, color.NRGBA{R: uint8(30 * x), G: uint8(50 * y), B: 90, A: 255})
		}
	}
	var fixturePNG, fixtureJPEG bytes.Buffer
	if png.Encode(&fixturePNG, art) != nil || jpeg.Encode(&fixtureJPEG, art, &jpeg.Options{Quality: 95}) != nil {
		t.Fatal("could not encode the Sharp fixtures")
	}
	// The fixture's EXIF orientation is 6, a clockwise quarter-turn.
	exif := []byte{0xff, 0xe1, 0, 34, 'E', 'x', 'i', 'f', 0, 0,
		'M', 'M', 0, 42, 0, 0, 0, 8, 0, 1, 1, 18, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0, 0, 0, 0}
	jpegBytes := fixtureJPEG.Bytes()
	oriented := bytes.Join([][]byte{jpegBytes[:2], exif, jpegBytes[2:]}, nil)
	directory := t.TempDir()
	if os.WriteFile(filepath.Join(directory, "go-input.png"), fixturePNG.Bytes(), 0600) != nil ||
		os.WriteFile(filepath.Join(directory, "go-oriented.jpg"), oriented, 0600) != nil {
		t.Fatal("could not write the Sharp fixtures")
	}
	const reference = `
import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createProvider} from '@molecule/api-image-sharp';
const dir=process.argv[1];
const source=await readFile(join(dir,'go-input.png'));
const oriented=await readFile(join(dir,'go-oriented.jpg'));
const provider=createProvider({progressive:true,defaultPngCompression:3});
assert.equal((await provider.getMetadata(oriented)).orientation,6);
for (const [name,result] of Object.entries({
  'crop.png':await provider.crop(source,{left:1,top:0,width:3,height:2}),
  'flip.png':await provider.flip(source),
  'flop.png':await provider.flop(source),
  'rotate.png':await provider.rotate(source,{angle:90}),
  'resized.jpg':await provider.resize(oriented,{width:4}),
  'optimized.jpg':await provider.optimize(oriented,{format:'jpeg'}),
  'converted.png':await provider.convert(oriented,'png'),
  'progressive.jpg':await provider.convert(source,'jpeg'),
})) await writeFile(join(dir,name),result,{mode:0o600});
const limited=createProvider({limitInputPixels:12});
assert.equal((await limited.getMetadata(source)).width,6);
await assert.rejects(limited.resize(source,{width:2}),/pixel limit/i);
`
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", reference, directory)
	command.Dir = fixture
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	if err := command.Run(); err != nil {
		t.Fatal("the published Sharp provider could not generate the raster fixtures")
	}
	read := func(t *testing.T, name string) []byte {
		t.Helper()
		data, err := os.ReadFile(filepath.Join(directory, name))
		if err != nil {
			t.Fatal("could not read the published Sharp fixture")
		}
		return data
	}
	for _, transform := range []struct {
		name string
		run  func() ([]byte, error)
	}{
		{"crop.png", func() ([]byte, error) {
			return provider.Crop(ctx, fixturePNG.Bytes(), bondimage.CropOptions{Left: 1, Width: 3, Height: 2})
		}},
		{"flip.png", func() ([]byte, error) { return provider.Flip(ctx, fixturePNG.Bytes()) }},
		{"flop.png", func() ([]byte, error) { return provider.Flop(ctx, fixturePNG.Bytes()) }},
		{"rotate.png", func() ([]byte, error) {
			return provider.Rotate(ctx, fixturePNG.Bytes(), bondimage.RotateOptions{Angle: 90})
		}},
	} {
		t.Run(transform.name, func(t *testing.T) {
			data, err := transform.run()
			if err != nil {
				t.Fatal(err)
			}
			actual, goErr := png.Decode(bytes.NewReader(data))
			expected, refErr := png.Decode(bytes.NewReader(read(t, transform.name)))
			if goErr != nil || refErr != nil || actual.Bounds() != expected.Bounds() {
				t.Fatal("the Go and published Sharp outputs had different geometry")
			}
			bounds := actual.Bounds()
			for y := bounds.Min.Y; y < bounds.Max.Y; y++ {
				for x := bounds.Min.X; x < bounds.Max.X; x++ {
					if color.NRGBAModel.Convert(actual.At(x, y)) != color.NRGBAModel.Convert(expected.At(x, y)) {
						t.Fatalf("the Go and published Sharp outputs differed at %v", image.Pt(x, y))
					}
				}
			}
		})
	}
	for _, transform := range []struct {
		name          string
		width, height int
		run           func() ([]byte, error)
	}{
		{"resized.jpg", 4, 6, func() ([]byte, error) { return provider.Resize(ctx, oriented, bondimage.ResizeOptions{Width: 4}) }},
		{"optimized.jpg", 4, 6, func() ([]byte, error) {
			return provider.Optimize(ctx, oriented, bondimage.OptimizeOptions{Format: bondimage.JPEG})
		}},
		{"converted.png", 6, 4, func() ([]byte, error) { return provider.Convert(ctx, oriented, bondimage.PNG, 0) }},
	} {
		t.Run(transform.name, func(t *testing.T) {
			data, err := transform.run()
			if err != nil {
				t.Fatal(err)
			}
			for _, output := range []struct {
				name string
				data []byte
			}{{"Go", data}, {"published", read(t, transform.name)}} {
				metadata, err := provider.GetMetadata(ctx, output.data)
				if err != nil || metadata.Width != transform.width || metadata.Height != transform.height || metadata.Orientation != nil {
					t.Fatalf("%s output measured %dx%d with an orientation tag present: %t, error: %v",
						output.name, metadata.Width, metadata.Height, metadata.Orientation != nil, err)
				}
			}
		})
	}
	progressive, err := provider.Convert(ctx, fixturePNG.Bytes(), bondimage.JPEG, 0)
	if err != nil || !bytes.Contains(progressive, []byte{0xff, 0xc2}) || !bytes.Contains(read(t, "progressive.jpg"), []byte{0xff, 0xc2}) {
		t.Fatal("the Go or published Sharp encoder omitted the progressive frame")
	}
	limited, err := sharp.New(sharp.Config{LimitInputPixels: 12})
	if err != nil {
		t.Fatal(err)
	}
	if meta, err := limited.GetMetadata(ctx, fixturePNG.Bytes()); err != nil || meta.Width != 6 {
		t.Fatal("the pixel limit changed metadata inspection")
	}
	if _, err := limited.Resize(ctx, fixturePNG.Bytes(), bondimage.ResizeOptions{Width: 2}); !errors.Is(err, bondimage.ErrInput) {
		t.Fatal("the configured input pixel limit was ignored")
	}
}
