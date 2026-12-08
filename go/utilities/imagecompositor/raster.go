package imagecompositor

import (
	"bytes"
	"context"
	"fmt"
	"image"
	"image/draw"
	"image/jpeg"
	"image/png"

	bondimage "github.com/molecule-dev/molecule/go/core/image"
	_ "golang.org/x/image/webp"
)

type FormatConverter interface {
	Convert(context.Context, []byte, bondimage.Format, int) ([]byte, error)
}

// NativeRaster decodes PNG, JPEG and WebP in Go. WebP encoding uses the
// supplied image provider, while PNG and JPEG encoding require no provider.
type NativeRaster struct{ WebPEncoder FormatConverter }

func (NativeRaster) Decode(ctx context.Context, encoded []byte) (RawImage, error) {
	if err := ctx.Err(); err != nil {
		return RawImage{}, err
	}
	if len(encoded) == 0 || len(encoded) > 16<<20 {
		return RawImage{}, ErrInvalid
	}
	config, format, err := image.DecodeConfig(bytes.NewReader(encoded))
	if err != nil || !validDimensions(config.Width, config.Height) {
		return RawImage{}, ErrInvalid
	}
	if format != string(PNG) && format != string(JPEG) && format != string(WebP) {
		return RawImage{}, bondimage.ErrUnsupported
	}
	source, _, err := image.Decode(bytes.NewReader(encoded))
	if err != nil {
		return RawImage{}, fmt.Errorf("%w: encoded image could not be decoded", ErrInvalid)
	}
	if source.Bounds().Dx() != config.Width || source.Bounds().Dy() != config.Height {
		return RawImage{}, ErrInvalid
	}
	if err := ctx.Err(); err != nil {
		return RawImage{}, err
	}
	raw := newRaw(config.Width, config.Height)
	target := raw.nrgba()
	draw.Draw(target, target.Bounds(), source, source.Bounds().Min, draw.Src)
	return raw, nil
}

func (r NativeRaster) Encode(ctx context.Context, raw RawImage, format Format, quality int) ([]byte, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if !raw.valid() || quality < 0 || quality > 100 {
		return nil, ErrInvalid
	}
	var output bytes.Buffer
	var err error
	switch format {
	case PNG:
		err = png.Encode(&output, raw.nrgba())
	case JPEG:
		if quality == 0 {
			quality = jpeg.DefaultQuality
		}
		err = jpeg.Encode(&output, raw.nrgba(), &jpeg.Options{Quality: quality})
	case WebP:
		if r.WebPEncoder == nil {
			return nil, bondimage.ErrUnsupported
		}
		if err := png.Encode(&output, raw.nrgba()); err != nil {
			return nil, err
		}
		return r.WebPEncoder.Convert(ctx, output.Bytes(), bondimage.WebP, quality)
	default:
		return nil, bondimage.ErrUnsupported
	}
	if err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return output.Bytes(), nil
}

func (NativeRaster) ResizeRaw(ctx context.Context, raw RawImage, width, height int) (RawImage, error) {
	if err := ctx.Err(); err != nil {
		return RawImage{}, err
	}
	if !raw.valid() || !validDimensions(width, height) {
		return RawImage{}, ErrInvalid
	}
	resized := newRaw(width, height)
	for y := range height {
		if err := ctx.Err(); err != nil {
			return RawImage{}, err
		}
		for x := range width {
			sourceX, sourceY := x*raw.Width/width, y*raw.Height/height
			source := 4 * (sourceY*raw.Width + sourceX)
			dest := 4 * (y*width + x)
			copy(resized.Data[dest:dest+4], raw.Data[source:source+4])
		}
	}
	return resized, nil
}

func (raw RawImage) nrgba() *image.NRGBA {
	return &image.NRGBA{Pix: raw.Data, Stride: raw.Width * 4, Rect: image.Rect(0, 0, raw.Width, raw.Height)}
}
