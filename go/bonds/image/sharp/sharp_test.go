package sharp_test

import (
	"bytes"
	"errors"
	"image"
	"image/color"
	"image/png"
	"os"
	"os/exec"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/image/sharp"
	bondimage "github.com/molecule-dev/molecule/go/core/image"
)

func TestNativeImageMagickAndAVIFLive(t *testing.T) {
	for _, tool := range []string{"magick", "ffmpeg"} {
		if _, err := exec.LookPath(tool); err != nil {
			if os.Getenv("MOLECULE_TEST_IMAGE_TOOLS") != "" {
				t.Fatalf("%s is required for live image verification", tool)
			}
			t.Skipf("%s is unavailable", tool)
		}
	}
	ctx := t.Context()
	p, err := sharp.New(sharp.Config{})
	if err != nil {
		t.Fatal(err)
	}
	fixture := image.NewNRGBA(image.Rect(0, 0, 8, 6))
	red := color.NRGBA{R: 255, A: 255}
	for y := range 3 {
		for x := range 3 {
			fixture.SetNRGBA(x, y, red)
		}
	}
	var buffer bytes.Buffer
	if err := png.Encode(&buffer, fixture); err != nil {
		t.Fatal(err)
	}
	input := buffer.Bytes()
	check := func(data []byte, width, height int, format string) bondimage.Metadata {
		t.Helper()
		info, err := p.GetMetadata(ctx, data)
		if err != nil || info.Width != width || info.Height != height || info.Format != format || info.Size != len(data) {
			t.Fatalf("image metadata for %s = %+v, %v", format, info, err)
		}
		return info
	}
	if info := check(input, 8, 6, "png"); !info.HasAlpha || info.Channels == nil {
		t.Fatalf("input alpha metadata = %+v", info)
	}
	for _, format := range []bondimage.Format{bondimage.PNG, bondimage.JPEG, bondimage.GIF, bondimage.TIFF, bondimage.WebP, bondimage.AVIF} {
		data, err := p.Convert(ctx, input, format, 80)
		if err != nil {
			t.Fatalf("convert native %s: %v", format, err)
		}
		info := check(data, 8, 6, string(format))
		if format == bondimage.AVIF && !info.HasAlpha {
			t.Fatal("FFmpeg AVIF conversion omitted the image alpha channel")
		}
	}
	thumbnail, err := p.Thumbnail(ctx, input, 3)
	if err != nil {
		t.Fatal(err)
	}
	check(thumbnail, 3, 3, "png")
	contained, err := p.Resize(ctx, input, bondimage.ResizeOptions{Width: 5, Height: 8, Fit: bondimage.Contain, Background: "#ffffff"})
	if err != nil {
		t.Fatal(err)
	}
	if info := check(contained, 5, 8, "png"); info.HasAlpha {
		t.Fatalf("opaque contain background did not cover the underlying transparency: %+v", info)
	}
	rotated, err := p.Rotate(ctx, input, bondimage.RotateOptions{Angle: 90})
	if err != nil {
		t.Fatal(err)
	}
	check(rotated, 6, 8, "png")
	progressive, err := p.Optimize(ctx, input, bondimage.OptimizeOptions{Format: bondimage.JPEG, Progressive: true})
	if err != nil || !bytes.Contains(progressive, []byte{0xff, 0xc2}) {
		t.Fatalf("progressive JPEG frame marker is missing: %v", err)
	}
	if _, err := p.GetMetadata(ctx, []byte("not an encoded raster")); !errors.Is(err, bondimage.ErrUnsupported) {
		t.Fatalf("unsupported format refusal = %v", err)
	}
}
