package jimp_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"image"
	"image/color"
	"image/jpeg"
	"os"
	"os/exec"
	"strconv"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/image/jimp"
	bondimage "github.com/molecule-dev/molecule/go/core/image"
)

func TestJimpEXIFAndJPEGQualityMatchPublishedProvider(t *testing.T) {
	reference := os.Getenv("MOLECULE_TEST_JIMP_NODE_DIR")
	if reference == "" {
		t.Skip("requires the pinned TypeScript Jimp package")
	}
	fixture := image.NewNRGBA(image.Rect(0, 0, 32, 24))
	for y := range fixture.Bounds().Dy() {
		for x := range fixture.Bounds().Dx() {
			fixture.SetNRGBA(x, y, color.NRGBA{R: 25 + uint8(x/16)*160, G: 25 + uint8(y/12)*160, B: 50, A: 255})
		}
	}
	var jpegImage bytes.Buffer
	if err := jpeg.Encode(&jpegImage, fixture, &jpeg.Options{Quality: 100}); err != nil {
		t.Fatal(err)
	}
	inputs := make(map[string][]byte)
	for orientation := uint16(1); orientation <= 8; orientation++ {
		order := binary.ByteOrder(binary.LittleEndian)
		if orientation%2 == 0 {
			order = binary.BigEndian
		}
		inputs[strconv.Itoa(int(orientation))] = exifJPEG(jpegImage.Bytes(), orientation, order, 8)
	}
	inputs["invalid"] = exifJPEG(jpegImage.Bytes(), 6, binary.LittleEndian, 0xffffffff)
	requests, err := json.Marshal(inputs)
	if err != nil {
		t.Fatal(err)
	}
	const script = `
import { readFileSync } from 'node:fs'
import { createProvider } from '@molecule/api-image-jimp'
const inputs = JSON.parse(readFileSync(0))
const p = createProvider({ defaultJpegQuality: 43 })
const samples = {}
for (const [name, base64] of Object.entries(inputs)) {
  const source = Buffer.from(base64, 'base64')
  samples[name] = { metadata: await p.getMetadata(source), png: (await p.convert(source,'png')).toString('base64') }
}
const source = Buffer.from(inputs['1'],'base64')
const quality = {}
for (const [name, result] of Object.entries({
  convert: await p.convert(source,'jpeg'),
  transform: await p.flip(source),
  optimize: await p.optimize(source),
  override: await p.optimize(source,{quality: 68}),
})) {
  const offset = result.indexOf(Buffer.from([0xff,0xdb]))
  if (offset < 0) throw new Error('expected a JPEG quantization table')
  quality[name] = result.subarray(offset+5, offset+69).toString('base64')
}
process.stdout.write(JSON.stringify({samples,quality}))
`
	ctx, cancel := context.WithTimeout(t.Context(), 25*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", script)
	command.Dir = reference
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	command.Stdin = bytes.NewReader(requests)
	output, err := command.Output()
	if err != nil {
		t.Fatal("the published Jimp package did not complete the EXIF and JPEG fixture")
	}
	var published struct {
		Samples map[string]struct {
			Metadata bondimage.Metadata
			PNG      []byte
		}
		Quality map[string]string
	}
	if err := json.Unmarshal(output, &published); err != nil || len(published.Samples) != len(inputs) {
		t.Fatal("the published Jimp package omitted EXIF cases")
	}
	p, err := jimp.New(jimp.Config{DefaultQuality: 43})
	if err != nil {
		t.Fatal(err)
	}
	for name, source := range inputs {
		t.Run(name, func(t *testing.T) {
			reference := published.Samples[name]
			metadata, err := p.GetMetadata(ctx, source)
			if err != nil || metadata != reference.Metadata {
				t.Fatal("the EXIF orientation did not preserve the published metadata shape")
			}
			output, err := p.Convert(ctx, source, bondimage.PNG, 0)
			if err != nil {
				t.Fatal("the EXIF-oriented JPEG could not be converted")
			}
			got, _, err := image.Decode(bytes.NewReader(output))
			want, _, wantErr := image.Decode(bytes.NewReader(reference.PNG))
			if err != nil || wantErr != nil || got.Bounds() != want.Bounds() {
				t.Fatal("the EXIF orientation changed the image geometry")
			}
			w, h := got.Bounds().Dx(), got.Bounds().Dy()
			for _, point := range []image.Point{{X: w / 4, Y: h / 4}, {X: 3 * w / 4, Y: h / 4}, {X: w / 4, Y: 3 * h / 4}, {X: 3 * w / 4, Y: 3 * h / 4}} {
				a, b := pixel(got, point.X, point.Y), pixel(want, point.X, point.Y)
				if distance(a.R, b.R) > 2 || distance(a.G, b.G) > 2 || distance(a.B, b.B) > 2 || a.A != b.A {
					t.Fatal("the EXIF orientation did not map a quadrant to the published position")
				}
			}
		})
	}
	source := inputs["1"]
	for key, apply := range map[string]func() ([]byte, error){
		"convert":   func() ([]byte, error) { return p.Convert(ctx, source, bondimage.JPEG, 0) },
		"transform": func() ([]byte, error) { return p.Flip(ctx, source) },
		"optimize":  func() ([]byte, error) { return p.Optimize(ctx, source, bondimage.OptimizeOptions{}) },
		"override":  func() ([]byte, error) { return p.Optimize(ctx, source, bondimage.OptimizeOptions{Quality: 68}) },
	} {
		t.Run(key, func(t *testing.T) {
			result, err := apply()
			if err != nil {
				t.Fatal(err)
			}
			offset := bytes.Index(result, []byte{0xff, 0xdb})
			if offset < 0 || len(result)-offset < 69 || base64.StdEncoding.EncodeToString(result[offset+5:offset+69]) != published.Quality[key] {
				t.Fatal("the Go and published JPEG encoders applied different quality settings")
			}
		})
	}
}

func exifJPEG(source []byte, orientation uint16, order binary.ByteOrder, offset uint32) []byte {
	const segmentLength = 34
	header := make([]byte, 2+segmentLength)
	copy(header, []byte{0xff, 0xe1, 0, segmentLength})
	copy(header[4:], "Exif\x00\x00")
	tiff := header[10:]
	if order == binary.LittleEndian {
		copy(tiff, "II")
	} else {
		copy(tiff, "MM")
	}
	order.PutUint16(tiff[2:], 42)
	order.PutUint32(tiff[4:], offset)
	order.PutUint16(tiff[8:], 1)
	order.PutUint16(tiff[10:], 0x112)
	order.PutUint16(tiff[12:], 3)
	order.PutUint32(tiff[14:], 1)
	order.PutUint16(tiff[18:], orientation)
	return bytes.Join([][]byte{source[:2], header, source[2:]}, nil)
}

func distance(a, b uint8) int {
	return max(int(a)-int(b), int(b)-int(a))
}
