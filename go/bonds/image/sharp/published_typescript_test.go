package sharp_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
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
import sharp from 'sharp';
const dir=process.argv[1];
const source=await readFile(join(dir,'go-input.png'));
const oriented=await readFile(join(dir,'go-oriented.jpg'));
const provider=createProvider({progressive:true,defaultPngCompression:3});
const retaining=createProvider({stripMetadata:false});
const transparent=await sharp({create:{width:43,height:41,channels:4,background:'rgba(248,16,40,0.5)'}}).png().toBuffer();
const tiffProvider=createProvider({defaultJpegQuality:35});
const defaultTiff=await tiffProvider.convert(transparent,'tiff');
assert.deepEqual(defaultTiff,await tiffProvider.convert(transparent,'tiff',35));
const marked=await sharp(oriented).withExifMerge({IFD0:{ImageDescription:'go-sharp-fixture-metadata'}}).jpeg().toBuffer();
const profiled=await sharp(oriented).withMetadata({orientation:6,density:144})
  .withExifMerge({IFD0:{ImageDescription:'go-sharp-avif-exif'}})
  .withXmp('<x:xmpmeta xmlns:x="adobe:ns:meta/">go-sharp-avif-xmp</x:xmpmeta>').jpeg().toBuffer();
assert.equal((await provider.getMetadata(oriented)).orientation,6);
for (const [name,result] of Object.entries({
  'crop.png':await provider.crop(source,{left:1,top:0,width:3,height:2}),
  'flip.png':await provider.flip(source),
  'flop.png':await provider.flop(source),
  'rotate.png':await provider.rotate(source,{angle:90}),
  'rotate-oblique.png':await provider.rotate(source,{angle:45,background:'#aabbcc'}),
  'rotate-default.png':await provider.rotate(source,{angle:45}),
  'cover.png':await provider.resize(source,{width:3,height:9,fit:'cover',withoutEnlargement:true}),
  'contain.png':await provider.resize(source,{width:9,height:2,fit:'contain',background:'#112233',withoutEnlargement:true}),
  'fill.png':await provider.resize(source,{width:9,height:2,fit:'fill',withoutEnlargement:true}),
  'inside.png':await provider.resize(source,{width:9,height:2,fit:'inside',withoutEnlargement:true}),
  'outside.png':await provider.resize(source,{width:3,height:9,fit:'outside',withoutEnlargement:true}),
  'resized.jpg':await provider.resize(oriented,{width:4}),
  'optimized.jpg':await provider.optimize(oriented,{format:'jpeg'}),
  'converted.png':await provider.convert(oriented,'png'),
  'progressive.jpg':await provider.convert(source,'jpeg'),
  'marked.jpg':marked,
  'optimize-retained.jpg':await provider.optimize(marked,{stripMetadata:false}),
  'resize-retained.jpg':await retaining.resize(marked,{width:4}),
  'optimize-redacted.jpg':await retaining.optimize(marked,{stripMetadata:true}),
  'profiled.jpg':profiled,
  'reference-retained.avif':await provider.optimize(profiled,{format:'avif',stripMetadata:false}),
  'reference-redacted.avif':await retaining.optimize(profiled,{format:'avif',stripMetadata:true}),
  'go-alpha.png':transparent,
  'reference-alpha.jpg':await provider.convert(transparent,'jpeg'),
  'reference-alpha.tiff':defaultTiff,
  'reference-progressive-hint.webp':await provider.optimize(transparent,{format:'webp',progressive:true}),
})) await writeFile(join(dir,name),result,{mode:0o600});
const limited=createProvider({limitInputPixels:12});
assert.equal((await limited.getMetadata(source)).width,6);
await assert.rejects(limited.resize(source,{width:2}),/pixel limit/i);
const metadata = {};
for (const [name, pipeline] of Object.entries({
  'default-metadata.png':sharp(source).png(),
  'density.png':sharp(source).withMetadata({density:300}).png(),
  'density.jpg':sharp(source).withMetadata({density:300}).jpeg(),
  'gray.png':sharp(source).toColourspace('b-w').png(),
  'palette.png':sharp({create:{width:6,height:4,channels:4,background:'rgba(40,20,15,0.5)'}}).png({palette:true}),
})) {
  const result=await pipeline.toBuffer();
  metadata[name]=await provider.getMetadata(result);
  await writeFile(join(dir,name),result,{mode:0o600});
}
await writeFile(join(dir,'metadata.json'),JSON.stringify(metadata),{mode:0o600});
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
	t.Run("alpha-and-tiff-encoding", func(t *testing.T) {
		input := read(t, "go-alpha.png")
		photo, err := sharp.New(sharp.Config{DefaultJPEGQuality: 35})
		if err != nil {
			t.Fatal(err)
		}
		tiff, err := photo.Convert(ctx, input, bondimage.TIFF, 0)
		if err != nil {
			t.Fatal(err)
		}
		explicit, err := photo.Convert(ctx, input, bondimage.TIFF, 35)
		if err != nil || !bytes.Equal(tiff, explicit) {
			t.Fatal("TIFF did not use the configured JPEG quality by default")
		}
		jpg, err := provider.Convert(ctx, input, bondimage.JPEG, 0)
		if err != nil {
			t.Fatal(err)
		}
		webp, err := provider.Optimize(ctx, input, bondimage.OptimizeOptions{Format: bondimage.WebP, Progressive: true})
		if err != nil {
			t.Fatal(err)
		}
		for _, sample := range []struct {
			format  bondimage.Format
			native  []byte
			fixture string
			alpha   bool
		}{
			{bondimage.TIFF, tiff, "reference-alpha.tiff", false},
			{bondimage.JPEG, jpg, "reference-alpha.jpg", false},
			{bondimage.WebP, webp, "reference-progressive-hint.webp", true},
		} {
			published := read(t, sample.fixture)
			for _, data := range [][]byte{sample.native, published} {
				metadata, err := provider.GetMetadata(ctx, data)
				if err != nil || metadata.Format != string(sample.format) || metadata.Width != 43 || metadata.Height != 41 || metadata.HasAlpha != sample.alpha {
					t.Fatalf("%s did not match published geometry and alpha behavior: %v", sample.format, err)
				}
				if sample.format == bondimage.TIFF {
					command := exec.CommandContext(ctx, "magick", "identify", "-ping", "-format", "%C", "tiff:-[0]")
					command.Stdin = bytes.NewReader(data)
					compression, err := command.Output()
					if err != nil || string(compression) != "JPEG" {
						t.Fatal("TIFF did not match the published compression")
					}
				}
				if sample.alpha {
					continue
				}
				raster, err := provider.Decode(ctx, data)
				if err != nil || len(raster.Data) < 4 || raster.Data[0] < 110 || raster.Data[0] > 140 || raster.Data[1] > 22 || raster.Data[2] > 34 || raster.Data[3] != 255 {
					t.Fatalf("%s did not flatten transparency against the published black background: %v", sample.format, err)
				}
			}
		}
	})
	t.Run("metadata", func(t *testing.T) {
		var expectations map[string]bondimage.Metadata
		if err := json.Unmarshal(read(t, "metadata.json"), &expectations); err != nil || len(expectations) != 5 {
			t.Fatal("could not read the published metadata samples")
		}
		for name, expected := range expectations {
			t.Run(name, func(t *testing.T) {
				actual, err := provider.GetMetadata(ctx, read(t, name))
				if err != nil {
					t.Fatal(err)
				}
				if !reflect.DeepEqual(actual, expected) {
					actualJSON, _ := json.Marshal(actual)
					expectedJSON, _ := json.Marshal(expected)
					t.Fatalf("metadata differed: Go %s, TypeScript %s", actualJSON, expectedJSON)
				}
			})
		}
	})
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
	for _, example := range []struct {
		name, background string
		corner           color.NRGBA
	}{
		{"rotate-oblique.png", "#aabbcc", color.NRGBA{R: 170, G: 187, B: 204, A: 255}},
		{"rotate-default.png", "", color.NRGBA{A: 255}},
	} {
		t.Run(example.name, func(t *testing.T) {
			output, err := provider.Rotate(ctx, fixturePNG.Bytes(), bondimage.RotateOptions{Angle: 45, Background: example.background})
			if err != nil {
				t.Fatal(err)
			}
			for _, data := range [][]byte{output, read(t, example.name)} {
				decoded, err := png.Decode(bytes.NewReader(data))
				if err != nil || decoded.Bounds() != image.Rect(0, 0, 7, 7) || color.NRGBAModel.Convert(decoded.At(0, 0)) != example.corner {
					t.Fatal("rotation did not match the published canvas bounds and background")
				}
			}
		})
	}
	for _, example := range []struct {
		name          string
		width, height int
		options       bondimage.ResizeOptions
	}{
		{"cover.png", 3, 4, bondimage.ResizeOptions{Width: 3, Height: 9, Fit: bondimage.Cover}},
		{"contain.png", 9, 2, bondimage.ResizeOptions{Width: 9, Height: 2, Fit: bondimage.Contain, Background: "#112233"}},
		{"fill.png", 6, 2, bondimage.ResizeOptions{Width: 9, Height: 2, Fit: bondimage.Fill}},
		{"inside.png", 3, 2, bondimage.ResizeOptions{Width: 9, Height: 2, Fit: bondimage.Inside}},
		{"outside.png", 6, 4, bondimage.ResizeOptions{Width: 3, Height: 9, Fit: bondimage.Outside}},
	} {
		t.Run(example.name, func(t *testing.T) {
			example.options.WithoutEnlargement = true
			output, err := provider.Resize(ctx, fixturePNG.Bytes(), example.options)
			if err != nil {
				t.Fatal(err)
			}
			for _, data := range [][]byte{output, read(t, example.name)} {
				decoded, err := png.Decode(bytes.NewReader(data))
				if err != nil || decoded.Bounds() != image.Rect(0, 0, example.width, example.height) {
					t.Fatal("resize did not match the published geometry with enlargement disabled")
				}
				if example.options.Fit == bondimage.Contain && color.NRGBAModel.Convert(decoded.At(0, 0)) != (color.NRGBA{R: 17, G: 34, B: 51, A: 255}) {
					t.Fatal("contained resize did not preserve the requested padding color")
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
	marked := read(t, "marked.jpg")
	marker := []byte("go-sharp-fixture-metadata")
	if !bytes.Contains(marked, marker) {
		t.Fatal("the fixture is missing the EXIF description")
	}
	strip, keep := true, false
	retaining, err := sharp.New(sharp.Config{StripMetadata: &keep})
	if err != nil {
		t.Fatal(err)
	}
	for _, example := range []struct {
		name string
		keep bool
		run  func() ([]byte, error)
	}{
		{"optimize-retained.jpg", true, func() ([]byte, error) {
			return provider.Optimize(ctx, marked, bondimage.OptimizeOptions{StripMetadata: &keep})
		}},
		{"resize-retained.jpg", true, func() ([]byte, error) {
			return retaining.Resize(ctx, marked, bondimage.ResizeOptions{Width: 4})
		}},
		{"optimize-redacted.jpg", false, func() ([]byte, error) {
			return retaining.Optimize(ctx, marked, bondimage.OptimizeOptions{StripMetadata: &strip})
		}},
	} {
		t.Run(example.name, func(t *testing.T) {
			output, err := example.run()
			if err != nil {
				t.Fatal(err)
			}
			if bytes.Contains(output, marker) != example.keep || bytes.Contains(read(t, example.name), marker) != example.keep {
				t.Fatal("the Go and published Sharp providers did not honor the same metadata policy")
			}
		})
	}
	t.Run("avif-metadata-retention", func(t *testing.T) {
		if _, err := exec.LookPath("avifenc"); err != nil {
			if os.Getenv("MOLECULE_TEST_AVIF_ENCODER") == "1" {
				t.Fatal("the AVIF contract requires avifenc")
			}
			t.Skip("requires libavif's avifenc")
		}
		profiled := read(t, "profiled.jpg")
		for _, setting := range []struct {
			file  string
			strip bool
		}{{"go-retained.avif", false}, {"go-redacted.avif", true}} {
			data, err := provider.Optimize(ctx, profiled, bondimage.OptimizeOptions{
				Format: bondimage.AVIF, StripMetadata: &setting.strip,
			})
			if err != nil || os.WriteFile(filepath.Join(directory, setting.file), data, 0600) != nil {
				t.Fatal("the native AVIF encoder could not optimize the source")
			}
		}
		const verifyProfiles = `
import assert from 'node:assert/strict';
import {join} from 'node:path';
import sharp from 'sharp';
const dir=process.argv[1];
for (const implementation of ['go','reference']) {
  for (const mode of ['retained','redacted']) {
    const info=await sharp(join(dir,implementation+'-'+mode+'.avif')).metadata();
    assert.deepEqual([info.width,info.height],[4,6]);
    assert.equal(info.orientation,undefined);
    const kept=mode==='retained';
    assert.equal(info.exif?.includes(Buffer.from('go-sharp-avif-exif'))??false,kept);
    assert.equal(info.xmp?.includes(Buffer.from('go-sharp-avif-xmp'))??false,kept);
    assert.equal(Boolean(info.icc),kept);
  }
}
`
		probe := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", verifyProfiles, directory)
		probe.Dir = fixture
		probe.Env = []string{"PATH=" + os.Getenv("PATH")}
		if err := probe.Run(); err != nil {
			t.Fatal("the native AVIF and published Sharp encoders disagreed on dimensions or EXIF, XMP and ICC retention")
		}
	})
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
