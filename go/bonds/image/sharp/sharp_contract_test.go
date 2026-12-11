package sharp_test

import (
	"bytes"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/image/sharp"
	bondimage "github.com/molecule-dev/molecule/go/core/image"
)

func makeSharpTestFixtures(t *testing.T) (dir string, rgbaPNG, opaquePNG, jpgBytes, avifBytes []byte) {
	t.Helper()
	dir = t.TempDir()

	rgba := image.NewNRGBA(image.Rect(0, 0, 8, 6))
	rgba.SetNRGBA(0, 0, color.NRGBA{R: 255, G: 10, B: 20, A: 128})
	var rgbaBuf bytes.Buffer
	if err := png.Encode(&rgbaBuf, rgba); err != nil {
		t.Fatal(err)
	}
	rgbaPNG = rgbaBuf.Bytes()

	opaque := image.NewRGBA(image.Rect(0, 0, 8, 6))
	for y := range 6 {
		for x := range 8 {
			opaque.SetRGBA(x, y, color.RGBA{R: 40, G: 80, B: 120, A: 255})
		}
	}
	var opqBuf, jpgBuf bytes.Buffer
	if err := png.Encode(&opqBuf, opaque); err != nil {
		t.Fatal(err)
	}
	if err := jpeg.Encode(&jpgBuf, opaque, &jpeg.Options{Quality: 90}); err != nil {
		t.Fatal(err)
	}
	opaquePNG = opqBuf.Bytes()
	jpgBytes = jpgBuf.Bytes()
	avifBytes = []byte{0, 0, 0, 24, 'f', 't', 'y', 'p', 'a', 'v', 'i', 'f', 0, 0, 0, 0, 'a', 'v', 'i', 'f', 'm', 'i', 'f', '1'}
	return dir, rgbaPNG, opaquePNG, jpgBytes, avifBytes
}

func writeStubMagickTools(t *testing.T, dir string, rgbaPNG, jpgBytes, avifBytes []byte) (magickPath, ffmpegPath, avifencPath, identifyFile, logFile string) {
	t.Helper()
	if _, err := os.Stat("/bin/sh"); err != nil {
		t.Skip("/bin/sh is required for stub codec contract tests")
	}
	identifyFile = filepath.Join(dir, "identify.txt")
	logFile = filepath.Join(dir, "invocations.log")
	pngFile := filepath.Join(dir, "out.png")
	jpgFile := filepath.Join(dir, "out.jpg")
	gifFile := filepath.Join(dir, "out.gif")
	tiffFile := filepath.Join(dir, "out.tiff")
	webpFile := filepath.Join(dir, "out.webp")
	avifFile := filepath.Join(dir, "out.avif")
	raw8x6 := filepath.Join(dir, "raw-8x6.rgba")
	raw4x3 := filepath.Join(dir, "raw-4x3.rgba")

	for name, data := range map[string][]byte{
		identifyFile: []byte("8|6|srgba 4|300|PixelsPerInch|TopLeft\n"),
		pngFile:      rgbaPNG,
		jpgFile:      jpgBytes,
		gifFile:      []byte("GIF89a\x08\x00\x06\x00\x00\x00\x00;"),
		tiffFile:     []byte("II*\x00\x08\x00\x00\x00"),
		webpFile:     []byte("RIFF\x10\x00\x00\x00WEBPVP8 \x04\x00\x00\x00\x00\x00\x00\x00"),
		avifFile:     avifBytes,
		raw8x6:       bytes.Repeat([]byte{10, 20, 30, 255}, 8*6),
		raw4x3:       bytes.Repeat([]byte{40, 50, 60, 255}, 4*3),
	} {
		if err := os.WriteFile(name, data, 0600); err != nil {
			t.Fatal(err)
		}
	}

	magickPath = filepath.Join(dir, "fake-magick")
	magickScript := fmt.Sprintf(`#!/bin/sh
echo "MAGICK $*" >> %q
if [ "$1" = "identify" ]; then
  cat %q
  exit 0
fi
for last; do :; done
case "$last" in
  png:-) cat %q ;;
  jpeg:-) cat %q ;;
  gif:-) cat %q ;;
  tiff:-) cat %q ;;
  webp:-) cat %q ;;
  rgba:-)
    case " $* " in
      *" 4x3! "*) cat %q ;;
      *) cat %q ;;
    esac
    ;;
  *) exit 1 ;;
esac
`, logFile, identifyFile, pngFile, jpgFile, gifFile, tiffFile, webpFile, raw4x3, raw8x6)
	if err := os.WriteFile(magickPath, []byte(magickScript), 0700); err != nil {
		t.Fatal(err)
	}

	ffmpegPath = filepath.Join(dir, "fake-ffmpeg")
	ffmpegScript := fmt.Sprintf(`#!/bin/sh
echo "FFMPEG $*" >> %q
for last; do :; done
cat %q > "$last"
`, logFile, avifFile)
	if err := os.WriteFile(ffmpegPath, []byte(ffmpegScript), 0700); err != nil {
		t.Fatal(err)
	}

	avifencPath = filepath.Join(dir, "fake-avifenc")
	avifencScript := fmt.Sprintf(`#!/bin/sh
echo "AVIFENC $*" >> %q
for last; do :; done
cat %q > "$last"
`, logFile, avifFile)
	if err := os.WriteFile(avifencPath, []byte(avifencScript), 0700); err != nil {
		t.Fatal(err)
	}
	return magickPath, ffmpegPath, avifencPath, identifyFile, logFile
}

func TestSharpConfigAndValidationContract(t *testing.T) {
	dir, rgbaPNG, _, jpgBytes, avifBytes := makeSharpTestFixtures(t)
	magickPath, ffmpegPath, avifencPath, _, _ := writeStubMagickTools(t, dir, rgbaPNG, jpgBytes, avifBytes)

	// Invalid constructor configurations.
	badCompLow, badCompHigh := -1, 10
	for _, cfg := range []sharp.Config{
		{ImageMagickPath: filepath.Join(dir, "missing-magick")},
		{ImageMagickPath: magickPath, FFmpegPath: filepath.Join(dir, "missing-ffmpeg")},
		{ImageMagickPath: magickPath, AVIFEncoderPath: filepath.Join(dir, "missing-avifenc")},
		{ImageMagickPath: magickPath, Timeout: -time.Second},
		{ImageMagickPath: magickPath, LimitInputPixels: -1},
		{ImageMagickPath: magickPath, DefaultQuality: 101},
		{ImageMagickPath: magickPath, DefaultJPEGQuality: 101},
		{ImageMagickPath: magickPath, DefaultWebPQuality: -5},
		{ImageMagickPath: magickPath, DefaultAVIFQuality: 150},
		{ImageMagickPath: magickPath, DefaultPNGCompression: &badCompLow},
		{ImageMagickPath: magickPath, DefaultPNGCompression: &badCompHigh},
	} {
		if _, err := sharp.New(cfg); err == nil {
			t.Fatalf("expected sharp.New(%+v) to fail", cfg)
		}
	}

	p, err := sharp.New(sharp.Config{
		ImageMagickPath:  magickPath,
		FFmpegPath:       ffmpegPath,
		AVIFEncoderPath:  avifencPath,
		LimitInputPixels: 24,
	})
	if err != nil {
		t.Fatal(err)
	}
	if p.Name() != "sharp" {
		t.Fatalf("Name() = %q, want sharp", p.Name())
	}

	ctx := t.Context()
	// Empty input -> ErrInput, unknown format -> ErrUnsupported.
	if _, err := p.GetMetadata(ctx, nil); !errors.Is(err, bondimage.ErrInput) {
		t.Fatalf("empty input metadata returned %v", err)
	}
	if _, err := p.GetMetadata(ctx, []byte("plain text")); !errors.Is(err, bondimage.ErrUnsupported) {
		t.Fatalf("unknown format metadata returned %v", err)
	}
	// GetMetadata bypasses LimitInputPixels (8*6 = 48 > 24), while Resize enforces it.
	if meta, err := p.GetMetadata(ctx, rgbaPNG); err != nil || meta.Width != 8 || meta.Height != 6 {
		t.Fatalf("GetMetadata failed under LimitInputPixels: %+v, %v", meta, err)
	}
	if _, err := p.Resize(ctx, rgbaPNG, bondimage.ResizeOptions{Width: 4}); !errors.Is(err, bondimage.ErrInput) {
		t.Fatalf("Resize above LimitInputPixels returned %v", err)
	}

	// Unlimited provider checks parameter validation on each method.
	open, err := sharp.New(sharp.Config{ImageMagickPath: magickPath, FFmpegPath: ffmpegPath, AVIFEncoderPath: avifencPath})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := open.Resize(ctx, rgbaPNG, bondimage.ResizeOptions{Width: -1}); !errors.Is(err, bondimage.ErrInput) {
		t.Fatalf("negative resize width returned %v", err)
	}
	if _, err := open.Resize(ctx, rgbaPNG, bondimage.ResizeOptions{Width: 4, Fit: bondimage.Fit("stretch")}); !errors.Is(err, bondimage.ErrInput) {
		t.Fatalf("invalid fit returned %v", err)
	}
	if _, err := open.Resize(ctx, rgbaPNG, bondimage.ResizeOptions{Width: 4, Height: 4, Fit: bondimage.Contain, Background: "url(bad)"}); !errors.Is(err, bondimage.ErrInput) {
		t.Fatalf("invalid background returned %v", err)
	}
	if _, err := open.Crop(ctx, rgbaPNG, bondimage.CropOptions{Left: 6, Top: 0, Width: 4, Height: 2}); !errors.Is(err, bondimage.ErrInput) {
		t.Fatalf("out-of-bounds crop returned %v", err)
	}
	if _, err := open.Convert(ctx, rgbaPNG, "", 80); !errors.Is(err, bondimage.ErrUnsupported) {
		t.Fatalf("empty convert format returned %v", err)
	}
	if _, err := open.Convert(ctx, rgbaPNG, bondimage.JPEG, 101); !errors.Is(err, bondimage.ErrInput) {
		t.Fatalf("quality > 100 returned %v", err)
	}
	if _, err := open.Thumbnail(ctx, rgbaPNG, 0); !errors.Is(err, bondimage.ErrInput) {
		t.Fatalf("zero thumbnail size returned %v", err)
	}
	if _, err := open.Optimize(ctx, rgbaPNG, bondimage.OptimizeOptions{Quality: 101}); !errors.Is(err, bondimage.ErrInput) {
		t.Fatalf("optimize quality > 100 returned %v", err)
	}
	if _, err := open.Rotate(ctx, rgbaPNG, bondimage.RotateOptions{Angle: math.NaN()}); !errors.Is(err, bondimage.ErrInput) {
		t.Fatalf("NaN rotate angle returned %v", err)
	}
	if _, err := open.Encode(ctx, bondimage.RawImage{Width: 2, Height: 2, Data: []byte{1, 2}}, bondimage.PNG, 80); !errors.Is(err, bondimage.ErrInput) {
		t.Fatalf("short raw raster returned %v", err)
	}
	if _, err := open.Encode(ctx, bondimage.RawImage{Width: 1, Height: 1, Data: []byte{0, 0, 0, 255}}, bondimage.GIF, 80); !errors.Is(err, bondimage.ErrUnsupported) {
		t.Fatalf("unsupported raster encode format returned %v", err)
	}
}

func TestSharpStubCodecOperationsContract(t *testing.T) {
	dir, rgbaPNG, _, jpgBytes, avifBytes := makeSharpTestFixtures(t)
	magickPath, ffmpegPath, avifencPath, identifyFile, logFile := writeStubMagickTools(t, dir, rgbaPNG, jpgBytes, avifBytes)

	comp := 4
	keepMeta := false
	stripMeta := true
	p, err := sharp.New(sharp.Config{
		ImageMagickPath:       magickPath,
		FFmpegPath:            ffmpegPath,
		AVIFEncoderPath:       avifencPath,
		DefaultJPEGQuality:    73,
		DefaultWebPQuality:    81,
		DefaultAVIFQuality:    44,
		DefaultPNGCompression: &comp,
		Progressive:           true,
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()

	// Metadata parsing: trailing newline orientation, PixelsPerCentimeter -> PPI conversion, graya channels.
	if err := os.WriteFile(identifyFile, []byte("8|6|graya|118.11|PixelsPerCentimeter|RightTop\n"), 0600); err != nil {
		t.Fatal(err)
	}
	meta, err := p.GetMetadata(ctx, rgbaPNG)
	if err != nil || !meta.HasAlpha || meta.Channels == nil || *meta.Channels != 2 ||
		meta.Density == nil || *meta.Density != 300 || meta.Orientation == nil || *meta.Orientation != 6 {
		t.Fatalf("parsed metadata = %+v, %v", meta, err)
	}

	// Resize with orientation >= 5 swaps metadata dims for WithoutEnlargement (6x8 after auto-orient) and exercises all 5 fits.
	readLog := func() string {
		t.Helper()
		raw, err := os.ReadFile(logFile)
		if err != nil {
			t.Fatal(err)
		}
		_ = os.WriteFile(logFile, nil, 0600)
		return string(raw)
	}

	for _, tc := range []struct {
		opts bondimage.ResizeOptions
		want []string
	}{
		{bondimage.ResizeOptions{}, []string{"-auto-orient", "-strip", "-orient Undefined"}},
		{bondimage.ResizeOptions{Width: 4, Height: 9, Fit: bondimage.Cover, WithoutEnlargement: true}, []string{"-resize 4x9^>", "-extent 4x8"}},
		{bondimage.ResizeOptions{Width: 5, Height: 7, Fit: bondimage.Contain, Background: "#112233"}, []string{"-background #112233", "-extent 5x7"}},
		{bondimage.ResizeOptions{Width: 9, Height: 4, Fit: bondimage.Fill, WithoutEnlargement: true}, []string{"-resize 6x4!>"}},
		{bondimage.ResizeOptions{Width: 4, Height: 4, Fit: bondimage.Inside}, []string{"-resize 4x4"}},
		{bondimage.ResizeOptions{Width: 4, Height: 4, Fit: bondimage.Outside}, []string{"-resize 4x4^"}},
	} {
		_ = os.WriteFile(logFile, nil, 0600)
		if _, err := p.Resize(ctx, rgbaPNG, tc.opts); err != nil {
			t.Fatalf("Resize(%+v): %v", tc.opts, err)
		}
		logged := readLog()
		for _, snippet := range tc.want {
			if !strings.Contains(logged, snippet) {
				t.Fatalf("Resize(%+v) missing %q in:\n%s", tc.opts, snippet, logged)
			}
		}
	}

	// Reset identify to TopLeft srgba for remaining ops.
	if err := os.WriteFile(identifyFile, []byte("8|6|srgba 4|25.4|PixelsPerInch|TopLeft\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if m, err := p.GetMetadata(ctx, rgbaPNG); err != nil || m.Density != nil {
		t.Fatalf("default 25.4 DPI should be omitted, got %+v (%v)", m, err)
	}

	// Crop, Thumbnail, Flip, Flop, Rotate (90 vs oblique 45).
	_ = os.WriteFile(logFile, nil, 0600)
	if _, err := p.Crop(ctx, rgbaPNG, bondimage.CropOptions{Left: 1, Top: 2, Width: 4, Height: 3}); err != nil {
		t.Fatal(err)
	}
	if logged := readLog(); !strings.Contains(logged, "-crop 4x3+1+2 +repage") {
		t.Fatalf("crop argv missing geometry:\n%s", logged)
	}

	if _, err := p.Thumbnail(ctx, rgbaPNG, 4); err != nil {
		t.Fatal(err)
	}
	if logged := readLog(); strings.Contains(logged, "-auto-orient") || !strings.Contains(logged, "-extent 4x4") {
		t.Fatalf("thumbnail argv mismatch:\n%s", logged)
	}

	if _, err := p.Rotate(ctx, rgbaPNG, bondimage.RotateOptions{Angle: 45, Background: "#aabbcc"}); err != nil {
		t.Fatal(err)
	}
	if logged := readLog(); !strings.Contains(logged, "-background #aabbcc -rotate 45 +repage -gravity center -extent 10x10") {
		t.Fatalf("oblique rotate argv mismatch:\n%s", logged)
	}

	if _, err := p.Flip(ctx, rgbaPNG); err != nil {
		t.Fatal(err)
	}
	if logged := readLog(); !strings.Contains(logged, "-flip") {
		t.Fatalf("flip argv mismatch:\n%s", logged)
	}
	if _, err := p.Flop(ctx, rgbaPNG); err != nil {
		t.Fatal(err)
	}
	if logged := readLog(); !strings.Contains(logged, "-flop") {
		t.Fatalf("flop argv mismatch:\n%s", logged)
	}

	// Convert across all 6 formats: verifies per-format default qualities, JPEG/TIFF alpha flatten, progressive interlace, AVIF alpha filter.
	for _, tc := range []struct {
		format bondimage.Format
		want   []string
	}{
		{bondimage.PNG, []string{"-define png:compression-level=4", "-interlace PNG"}},
		{bondimage.JPEG, []string{"-quality 73", "-interlace Plane", "-background black -alpha remove -alpha off"}},
		{bondimage.WebP, []string{"-quality 81"}},
		{bondimage.TIFF, []string{"-quality 73", "-compress JPEG"}},
		{bondimage.GIF, []string{"gif:-"}},
		{bondimage.AVIF, []string{"FFMPEG", "alphaextract", "-crf 35"}},
	} {
		_ = os.WriteFile(logFile, nil, 0600)
		if _, err := p.Convert(ctx, rgbaPNG, tc.format, 0); err != nil {
			t.Fatalf("Convert(%s): %v", tc.format, err)
		}
		logged := readLog()
		for _, snippet := range tc.want {
			if !strings.Contains(logged, snippet) {
				t.Fatalf("Convert(%s) missing %q in:\n%s", tc.format, snippet, logged)
			}
		}
	}

	// Optimize AVIF with StripMetadata=false uses avifenc without --ignore-exif, and StripMetadata=true uses ffmpeg or strips.
	_ = os.WriteFile(logFile, nil, 0600)
	if _, err := p.Optimize(ctx, rgbaPNG, bondimage.OptimizeOptions{Format: bondimage.AVIF, StripMetadata: &keepMeta}); err != nil {
		t.Fatal(err)
	}
	if logged := readLog(); !strings.Contains(logged, "AVIFENC") || strings.Contains(logged, "--ignore-exif") || strings.Contains(logged, "-strip") {
		t.Fatalf("Optimize AVIF retain metadata mismatch:\n%s", logged)
	}
	if _, err := p.Optimize(ctx, rgbaPNG, bondimage.OptimizeOptions{Format: bondimage.JPEG, StripMetadata: &stripMeta, Quality: 60}); err != nil {
		t.Fatal(err)
	}
	if logged := readLog(); !strings.Contains(logged, "-auto-orient -strip") || !strings.Contains(logged, "-quality 60") {
		t.Fatalf("Optimize JPEG strip mismatch:\n%s", logged)
	}

	// RasterCodec Decode, ResizeRaw, Encode.
	raw, err := p.Decode(ctx, rgbaPNG)
	if err != nil || raw.Width != 8 || raw.Height != 6 || len(raw.Data) != 8*6*4 {
		t.Fatalf("Decode = %dx%d (%d bytes), %v", raw.Width, raw.Height, len(raw.Data), err)
	}
	resized, err := p.ResizeRaw(ctx, raw, 4, 3)
	if err != nil || resized.Width != 4 || resized.Height != 3 || len(resized.Data) != 4*3*4 {
		t.Fatalf("ResizeRaw = %dx%d (%d bytes), %v", resized.Width, resized.Height, len(resized.Data), err)
	}
	if encoded, err := p.Encode(ctx, resized, bondimage.WebP, 77); err != nil || !bytes.HasPrefix(encoded, []byte("RIFF")) {
		t.Fatalf("Encode WebP failed: %v", err)
	}
}
