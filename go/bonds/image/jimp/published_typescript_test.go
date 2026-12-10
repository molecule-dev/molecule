package jimp_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/png"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/image/jimp"
	bondimage "github.com/molecule-dev/molecule/go/core/image"
)

func TestJimpMatchesPublishedRasterOperations(t *testing.T) {
	reference := os.Getenv("MOLECULE_TEST_JIMP_NODE_DIR")
	if reference == "" {
		t.Skip("requires the pinned TypeScript Jimp package")
	}
	if !filepath.IsAbs(reference) {
		t.Fatal("use an absolute path for the TypeScript Jimp fixture")
	}
	fixture := image.NewNRGBA(image.Rect(0, 0, 6, 4))
	for y := range 4 {
		for x := range 6 {
			fixture.SetNRGBA(x, y, color.NRGBA{R: uint8(x * 40), G: uint8(y * 70), B: 50, A: 255})
		}
	}
	fixture.SetNRGBA(1, 1, color.NRGBA{R: 40, G: 70, B: 50, A: 127})
	fixture.SetNRGBA(5, 0, color.NRGBA{R: 240, G: 70, B: 50, A: 0})
	var input bytes.Buffer
	if err := png.Encode(&input, fixture); err != nil {
		t.Fatal(err)
	}
	const script = `
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createProvider,getSupportedFormats} from '@molecule/api-image-jimp';
const data = readFileSync(0);
const p = createProvider();
const formats = getSupportedFormats();
const results = {
  crop: await p.crop(data,{left:1,top:1,width:3,height:2}),
  flip: await p.flip(data),
  flop: await p.flop(data),
  rotateClockwise: await p.rotate(data,{angle:-90}),
  rotateArbitrary: await p.rotate(data,{angle:-27}),
  rotateNegative: await p.rotate(data,{angle:31}),
  rotateOdd: await p.rotate(await p.crop(data,{left:0,top:0,width:5,height:3}),{angle:-22}),
  resizeWidth: await p.resize(data,{width:3}),
  resizeHeight: await p.resize(data,{height:2}),
  resizeFill: await p.resize(data,{width:4,height:3}),
  resizeMixed: await p.resize(data,{width:9,height:2}),
  resizeStretch: await p.resize(data,{width:11,height:7}),
  resizeWidthOnlyPass: await p.resize(data,{width:4,height:4}),
  resizeToOne: await p.resize(data,{width:1,height:1}),
  thumbnail: await p.thumbnail(data,2),
  optimized: await p.optimize(data,{format:'jpeg',quality:70}),
};
for (const format of formats) results[format] = await p.convert(data,format,70);
for (const format of ['webp','avif']) await assert.rejects(p.convert(Buffer.alloc(0),format), /does not support/);
for (const input of [Buffer.from('RIFF0000WEBP'), Buffer.from('00000010667479706176696600000000','hex')]) await assert.rejects(p.getMetadata(input), /does not support/);
process.stdout.write(JSON.stringify({formats,metadata:await p.getMetadata(data),outputs:Object.fromEntries(
  Object.entries(results).map(([key,value])=>[key,value.toString('base64')]),
)}));
`
	ctx, cancel := context.WithTimeout(t.Context(), 25*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", script)
	command.Dir = reference
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "TZ=UTC"}
	command.Stdin = bytes.NewReader(input.Bytes())
	wire, err := command.Output()
	if err != nil {
		t.Fatal("the pinned Jimp package did not complete the raster fixture")
	}
	var published struct {
		Formats  []bondimage.Format
		Metadata bondimage.Metadata
		Outputs  map[string]string
	}
	if err := json.Unmarshal(wire, &published); err != nil || !reflect.DeepEqual(published.Formats, jimp.SupportedFormats()) {
		t.Fatal("the pinned Jimp package returned different format capabilities")
	}
	p, err := jimp.New(jimp.Config{})
	if err != nil {
		t.Fatal(err)
	}
	data := input.Bytes()
	metadata, err := p.GetMetadata(ctx, data)
	if err != nil || metadata != published.Metadata || !metadata.HasAlpha {
		t.Fatalf("metadata differs from published Jimp: Go %+v, TypeScript %+v, error %v", metadata, published.Metadata, err)
	}
	type rasterOperation struct {
		name   string
		format bondimage.Format
		pixels bool
		apply  func() ([]byte, error)
	}
	operations := []rasterOperation{
		{"crop", bondimage.PNG, true, func() ([]byte, error) {
			return p.Crop(ctx, data, bondimage.CropOptions{Left: 1, Top: 1, Width: 3, Height: 2})
		}},
		{"flip", bondimage.PNG, true, func() ([]byte, error) { return p.Flip(ctx, data) }},
		{"flop", bondimage.PNG, true, func() ([]byte, error) { return p.Flop(ctx, data) }},
		// The published Jimp plugin uses counterclockwise degrees, while the core interface specifies clockwise.
		{"rotateClockwise", bondimage.PNG, true, func() ([]byte, error) {
			return p.Rotate(ctx, data, bondimage.RotateOptions{Angle: 90})
		}},
		{"rotateArbitrary", bondimage.PNG, true, func() ([]byte, error) {
			return p.Rotate(ctx, data, bondimage.RotateOptions{Angle: 27})
		}},
		{"rotateNegative", bondimage.PNG, true, func() ([]byte, error) {
			return p.Rotate(ctx, data, bondimage.RotateOptions{Angle: -31})
		}},
		{"rotateOdd", bondimage.PNG, true, func() ([]byte, error) {
			odd, err := p.Crop(ctx, data, bondimage.CropOptions{Width: 5, Height: 3})
			if err != nil {
				return nil, err
			}
			return p.Rotate(ctx, odd, bondimage.RotateOptions{Angle: 22})
		}},
		{"resizeWidth", bondimage.PNG, true, func() ([]byte, error) {
			return p.Resize(ctx, data, bondimage.ResizeOptions{Width: 3})
		}},
		{"resizeHeight", bondimage.PNG, true, func() ([]byte, error) {
			return p.Resize(ctx, data, bondimage.ResizeOptions{Height: 2})
		}},
		{"resizeFill", bondimage.PNG, true, func() ([]byte, error) {
			return p.Resize(ctx, data, bondimage.ResizeOptions{Width: 4, Height: 3})
		}},
		{"resizeMixed", bondimage.PNG, true, func() ([]byte, error) {
			return p.Resize(ctx, data, bondimage.ResizeOptions{Width: 9, Height: 2})
		}},
		{"resizeStretch", bondimage.PNG, true, func() ([]byte, error) {
			return p.Resize(ctx, data, bondimage.ResizeOptions{Width: 11, Height: 7})
		}},
		{"resizeWidthOnlyPass", bondimage.PNG, true, func() ([]byte, error) {
			return p.Resize(ctx, data, bondimage.ResizeOptions{Width: 4, Height: 4})
		}},
		{"resizeToOne", bondimage.PNG, true, func() ([]byte, error) {
			return p.Resize(ctx, data, bondimage.ResizeOptions{Width: 1, Height: 1})
		}},
		{"thumbnail", bondimage.PNG, true, func() ([]byte, error) { return p.Thumbnail(ctx, data, 2) }},
		{"optimized", bondimage.JPEG, false, func() ([]byte, error) {
			return p.Optimize(ctx, data, bondimage.OptimizeOptions{Format: bondimage.JPEG, Quality: 70})
		}},
	}
	for _, format := range published.Formats {
		operations = append(operations, rasterOperation{string(format), format, format == bondimage.PNG, func() ([]byte, error) {
			return p.Convert(ctx, data, format, 70)
		}})
	}
	for _, operation := range operations {
		t.Run(operation.name, func(t *testing.T) {
			original, err := base64.StdEncoding.DecodeString(published.Outputs[operation.name])
			if err != nil || len(original) == 0 {
				t.Fatal("missing published raster output")
			}
			actual, err := operation.apply()
			if err != nil {
				t.Fatal(err)
			}
			want, wantFormat, err := image.Decode(bytes.NewReader(original))
			if err != nil {
				t.Fatalf("decode published output: %v", err)
			}
			got, gotFormat, err := image.Decode(bytes.NewReader(actual))
			if err != nil {
				t.Fatalf("decode Go output: %v", err)
			}
			if wantFormat != string(operation.format) || gotFormat != wantFormat || got.Bounds() != want.Bounds() {
				t.Fatalf("raster geometry or codec differs: Go %s %v, TypeScript %s %v", gotFormat, got.Bounds(), wantFormat, want.Bounds())
			}
			if operation.pixels {
				for y := range got.Bounds().Dy() {
					for x := range got.Bounds().Dx() {
						if pixel(got, x, y) != pixel(want, x, y) {
							t.Fatalf("pixel (%d, %d) differs from the published output", x, y)
						}
					}
				}
			}
		})
	}
	for _, format := range []bondimage.Format{bondimage.WebP, bondimage.AVIF} {
		if _, err := p.Convert(ctx, nil, format, 0); !errors.Is(err, bondimage.ErrUnsupported) {
			t.Fatalf("Go Jimp accepted unsupported output %s: %v", format, err)
		}
	}
	for _, data := range []string{"RIFF0000WEBP", "\x00\x00\x00\x10ftypavif\x00\x00\x00\x00"} {
		if _, err := p.GetMetadata(ctx, []byte(data)); !errors.Is(err, bondimage.ErrUnsupported) {
			t.Fatalf("Go Jimp accepted an unsupported input format: %v", err)
		}
	}
}
