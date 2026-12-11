package jimp_test

import (
	"bytes"
	"errors"
	"image"
	"image/color"
	"image/png"
	"slices"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/image/jimp"
	bondimage "github.com/molecule-dev/molecule/go/core/image"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"golang.org/x/image/bmp"
)

func TestNativeImageTransformContract(t *testing.T) {
	ctx := t.Context()
	var registry bond.Registry
	if _, err := bondimage.GetMetadata(ctx, &registry, nil); !errors.Is(err, bondimage.ErrUnbonded) {
		t.Fatalf("unbonded image metadata error = %v", err)
	}
	provider, err := jimp.New(jimp.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := bondimage.SetProvider(&registry, provider); err != nil || !bondimage.HasProvider(&registry) {
		t.Fatalf("bind image provider: %v", err)
	}
	red, blue := color.NRGBA{R: 255, A: 255}, color.NRGBA{B: 255, A: 255}
	fixture := image.NewNRGBA(image.Rect(0, 0, 4, 2))
	fixture.SetNRGBA(0, 0, red)
	fixture.SetNRGBA(3, 1, blue)
	var buffer bytes.Buffer
	if err := png.Encode(&buffer, fixture); err != nil {
		t.Fatal(err)
	}
	input := buffer.Bytes()
	if info, err := bondimage.GetMetadata(ctx, &registry, input); err != nil || info.Width != 4 || info.Height != 2 || info.Format != "png" || !info.HasAlpha || info.Size != len(input) {
		t.Fatalf("image metadata = %+v, %v", info, err)
	}
	for _, check := range []struct {
		option bondimage.ResizeOptions
		width  int
		height int
	}{
		{bondimage.ResizeOptions{Width: 3, Height: 3, Fit: bondimage.Cover}, 3, 3},
		{bondimage.ResizeOptions{Width: 3, Height: 3, Fit: bondimage.Contain, Background: "#ffffff"}, 3, 3},
		{bondimage.ResizeOptions{Width: 3, Height: 3, Fit: bondimage.Fill}, 3, 3},
		{bondimage.ResizeOptions{Width: 2, Height: 2, Fit: bondimage.Inside}, 2, 1},
		{bondimage.ResizeOptions{Width: 2, Height: 2, Fit: bondimage.Outside}, 4, 2},
		{bondimage.ResizeOptions{Width: 40, WithoutEnlargement: true}, 4, 2},
		{bondimage.ResizeOptions{Height: 4}, 8, 4},
	} {
		value, err := bondimage.Resize(ctx, &registry, input, check.option)
		if err != nil {
			t.Fatal(err)
		}
		img := decode(t, value)
		if img.Bounds().Dx() != check.width || img.Bounds().Dy() != check.height {
			t.Fatalf("resize %+v produced %v", check.option, img.Bounds())
		}
	}
	tile, err := bondimage.Thumbnail(ctx, &registry, input, 3)
	if err != nil || decode(t, tile).Bounds().Size() != image.Pt(3, 3) {
		t.Fatalf("thumbnail dimensions: %v", err)
	}
	crop, err := bondimage.Crop(ctx, &registry, input, bondimage.CropOptions{Left: 3, Top: 1, Width: 1, Height: 1})
	if err != nil || pixel(decode(t, crop), 0, 0) != blue {
		t.Fatalf("crop at source edge: %v", err)
	}
	if _, err := bondimage.Crop(ctx, &registry, input, bondimage.CropOptions{Left: 4, Top: 1, Width: 1, Height: 1}); !errors.Is(err, bondimage.ErrInput) {
		t.Fatalf("out-of-range crop error = %v", err)
	}
	rotated, err := bondimage.Rotate(ctx, &registry, input, bondimage.RotateOptions{Angle: 90})
	if err != nil {
		t.Fatal(err)
	}
	turned := decode(t, rotated)
	if turned.Bounds().Size() != image.Pt(2, 4) || pixel(turned, 1, 0) != red || pixel(turned, 0, 3) != blue {
		t.Fatalf("clockwise rotation moved the marked pixels incorrectly: %v", turned.Bounds())
	}
	flipped, err := bondimage.Flip(ctx, &registry, input)
	if err != nil || pixel(decode(t, flipped), 0, 1) != red {
		t.Fatalf("vertical flip did not preserve the sample pixel: %v", err)
	}
	flopped, err := bondimage.Flop(ctx, &registry, input)
	if err != nil || pixel(decode(t, flopped), 3, 0) != red {
		t.Fatalf("horizontal flip did not preserve the sample pixel: %v", err)
	}
	for _, format := range jimp.SupportedFormats() {
		data, err := bondimage.Convert(ctx, &registry, input, format, 70)
		if err != nil {
			t.Fatalf("convert %s: %v", format, err)
		}
		if metadata, err := provider.GetMetadata(ctx, data); err != nil || metadata.Format != string(format) || metadata.Width != 4 || metadata.Height != 2 {
			t.Fatalf("converted %s metadata = %+v, %v", format, metadata, err)
		}
	}
	if slices.Contains(jimp.SupportedFormats(), bondimage.WebP) {
		t.Fatal("native Jimp binding advertised WebP output")
	}
	if _, err := provider.Convert(ctx, nil, bondimage.WebP, 80); !errors.Is(err, bondimage.ErrUnsupported) {
		t.Fatalf("unsupported WebP request error = %v", err)
	}
	optimized, err := bondimage.Optimize(ctx, &registry, input, bondimage.OptimizeOptions{Format: bondimage.JPEG, Quality: 60})
	if err != nil || len(optimized) < 2 || !bytes.HasPrefix(optimized, []byte("\xff\xd8")) {
		t.Fatalf("optimized JPEG size = %d, %v", len(optimized), err)
	}
}

func TestJimpTransformsPreserveBMPInputFormat(t *testing.T) {
	ctx := t.Context()
	provider, err := jimp.New(jimp.Config{})
	if err != nil {
		t.Fatal(err)
	}
	picture := image.NewRGBA(image.Rect(0, 0, 3, 2))
	red := color.RGBA{R: 255, A: 255}
	picture.SetRGBA(0, 0, red)
	var wire bytes.Buffer
	if err := bmp.Encode(&wire, picture); err != nil {
		t.Fatal(err)
	}
	input := wire.Bytes()
	flopped, err := provider.Flop(ctx, input)
	if err != nil || !bytes.HasPrefix(flopped, []byte("BM")) || pixel(decode(t, flopped), 2, 0).R != 255 {
		t.Fatalf("BMP horizontal flip lost format or pixels: %v", err)
	}
	optimized, err := provider.Optimize(ctx, input, bondimage.OptimizeOptions{})
	if err != nil || !bytes.HasPrefix(optimized, []byte("BM")) {
		t.Fatalf("default BMP optimization changed its format: %v", err)
	}
	metadata, err := provider.GetMetadata(ctx, optimized)
	if err != nil || metadata.Format != "bmp" || metadata.Width != 3 || metadata.Height != 2 {
		t.Fatalf("BMP metadata changed: %+v, %v", metadata, err)
	}
	if _, err := provider.Convert(ctx, input, bondimage.Format("bmp"), 0); !errors.Is(err, bondimage.ErrUnsupported) {
		t.Fatalf("explicit BMP conversion unexpectedly returned %v", err)
	}
}

func decode(t *testing.T, data []byte) image.Image {
	t.Helper()
	img, _, err := image.Decode(bytes.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	return img
}

func pixel(input image.Image, x, y int) color.NRGBA {
	return color.NRGBAModel.Convert(input.At(x, y)).(color.NRGBA)
}
