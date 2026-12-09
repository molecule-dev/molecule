// Package jimp provides in-process raster transformations with Go image codecs.
package jimp

import (
	"bytes"
	"context"
	"image"
	"image/draw"
	"image/gif"
	"image/jpeg"
	"image/png"
	"math"

	bondimage "github.com/molecule-dev/molecule/go/core/image"
	"github.com/molecule-dev/molecule/go/internal/imagewire"
	"golang.org/x/image/bmp"
	"golang.org/x/image/tiff"
)

const maxInput = 32 << 20
const maxDimension = 8192
const maxPixels = 16 << 20
const bmpFormat bondimage.Format = "bmp"

type Config struct{ DefaultQuality int }

type Provider struct{ quality int }

var (
	_ bondimage.Provider = (*Provider)(nil)
	_ bondimage.Rotator  = (*Provider)(nil)
	_ bondimage.Flipper  = (*Provider)(nil)
	_ bondimage.Flopper  = (*Provider)(nil)
)

func New(config Config) (*Provider, error) {
	if config.DefaultQuality < 0 || config.DefaultQuality > 100 {
		return nil, bondimage.ErrInput
	}
	return &Provider{quality: config.DefaultQuality}, nil
}

func (*Provider) Name() string { return "jimp" }

func SupportedFormats() []bondimage.Format {
	return []bondimage.Format{bondimage.JPEG, bondimage.PNG, bondimage.GIF, bondimage.TIFF}
}

func supported(format bondimage.Format) bool {
	switch format {
	case bondimage.JPEG, bondimage.PNG, bondimage.GIF, bondimage.TIFF:
		return true
	}
	return false
}

func decode(ctx context.Context, input []byte) (image.Image, bondimage.Format, error) {
	if err := ctx.Err(); err != nil {
		return nil, "", err
	}
	if len(input) == 0 || len(input) > maxInput {
		return nil, "", bondimage.ErrInput
	}
	if format := imagewire.Detect(input); format == bondimage.WebP || format == bondimage.AVIF {
		return nil, "", bondimage.ErrUnsupported
	}
	config, _, err := image.DecodeConfig(bytes.NewReader(input))
	if err != nil || !dimensions(config.Width, config.Height) {
		return nil, "", bondimage.ErrInput
	}
	pixels, format, err := image.Decode(bytes.NewReader(input))
	if err != nil {
		return nil, "", bondimage.ErrInput
	}
	if format == string(bondimage.GIF) {
		full := image.Rect(0, 0, config.Width, config.Height)
		if !pixels.Bounds().In(full) {
			return nil, "", bondimage.ErrInput
		}
		if pixels.Bounds() != full {
			canvas := image.NewNRGBA(full)
			draw.Draw(canvas, pixels.Bounds(), pixels, pixels.Bounds().Min, draw.Src)
			pixels = canvas
		}
	} else if pixels.Bounds().Dx() != config.Width || pixels.Bounds().Dy() != config.Height {
		return nil, "", bondimage.ErrInput
	}
	return pixels, bondimage.Format(format), ctx.Err()
}

func dimensions(width, height int) bool {
	return width > 0 && height > 0 && width <= maxDimension && height <= maxDimension && height <= maxPixels/width
}

func (p *Provider) encode(ctx context.Context, input image.Image, format bondimage.Format, quality int) ([]byte, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	var output bytes.Buffer
	var err error
	if quality == 0 {
		quality = p.quality
	}
	if quality == 0 {
		quality = 80
	}
	switch format {
	case bondimage.JPEG:
		err = jpeg.Encode(&output, input, &jpeg.Options{Quality: quality})
	case bondimage.PNG:
		err = png.Encode(&output, input)
	case bondimage.GIF:
		err = gif.Encode(&output, input, nil)
	case bondimage.TIFF:
		err = tiff.Encode(&output, input, &tiff.Options{Compression: tiff.Deflate})
	case bmpFormat:
		err = bmp.Encode(&output, input)
	default:
		return nil, bondimage.ErrUnsupported
	}
	if err != nil {
		return nil, bondimage.ErrInput
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return output.Bytes(), nil
}

func outputFormat(format bondimage.Format) bondimage.Format {
	if supported(format) || format == bmpFormat {
		return format
	}
	return bondimage.PNG
}

func (p *Provider) Convert(ctx context.Context, input []byte, format bondimage.Format, quality int) ([]byte, error) {
	if !supported(format) {
		return nil, bondimage.ErrUnsupported
	}
	if quality < 0 || quality > 100 {
		return nil, bondimage.ErrInput
	}
	pixels, _, err := decode(ctx, input)
	if err != nil {
		return nil, err
	}
	return p.encode(ctx, pixels, format, quality)
}

func (p *Provider) Optimize(ctx context.Context, input []byte, options bondimage.OptimizeOptions) ([]byte, error) {
	if options.Progressive || options.StripMetadata != nil && !*options.StripMetadata || options.Format != "" && !supported(options.Format) {
		return nil, bondimage.ErrUnsupported
	}
	if options.Quality < 0 || options.Quality > 100 {
		return nil, bondimage.ErrInput
	}
	pixels, format, err := decode(ctx, input)
	if err != nil {
		return nil, err
	}
	if options.Format != "" {
		format = options.Format
	}
	return p.encode(ctx, pixels, outputFormat(format), options.Quality)
}

func (*Provider) GetMetadata(ctx context.Context, input []byte) (bondimage.Metadata, error) {
	pixels, format, err := decode(ctx, input)
	if err != nil {
		return bondimage.Metadata{}, err
	}
	opaque := format == bondimage.JPEG
	if value, ok := pixels.(interface{ Opaque() bool }); ok {
		opaque = value.Opaque()
	}
	return bondimage.Metadata{Width: pixels.Bounds().Dx(), Height: pixels.Bounds().Dy(), Format: string(format), Size: len(input), HasAlpha: !opaque}, ctx.Err()
}

func (p *Provider) Crop(ctx context.Context, input []byte, options bondimage.CropOptions) ([]byte, error) {
	if options.Left < 0 || options.Top < 0 || !dimensions(options.Width, options.Height) {
		return nil, bondimage.ErrInput
	}
	pixels, format, err := decode(ctx, input)
	if err != nil {
		return nil, err
	}
	bounds := pixels.Bounds()
	if options.Left > bounds.Dx()-options.Width || options.Top > bounds.Dy()-options.Height {
		return nil, bondimage.ErrInput
	}
	result := image.NewNRGBA(image.Rect(0, 0, options.Width, options.Height))
	draw.Draw(result, result.Bounds(), pixels, bounds.Min.Add(image.Pt(options.Left, options.Top)), draw.Src)
	return p.encode(ctx, result, outputFormat(format), 0)
}

func (p *Provider) Thumbnail(ctx context.Context, input []byte, size int) ([]byte, error) {
	if !dimensions(size, size) {
		return nil, bondimage.ErrInput
	}
	return p.Resize(ctx, input, bondimage.ResizeOptions{Width: size, Height: size, Fit: bondimage.Cover})
}

func (p *Provider) Flip(ctx context.Context, input []byte) ([]byte, error) {
	return p.flip(ctx, input, false)
}
func (p *Provider) Flop(ctx context.Context, input []byte) ([]byte, error) {
	return p.flip(ctx, input, true)
}

func (p *Provider) flip(ctx context.Context, input []byte, horizontal bool) ([]byte, error) {
	pixels, format, err := decode(ctx, input)
	if err != nil {
		return nil, err
	}
	bounds := pixels.Bounds()
	width, height := bounds.Dx(), bounds.Dy()
	result := image.NewNRGBA(image.Rect(0, 0, width, height))
	for y := range height {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		for x := range width {
			sx, sy := x, y
			if horizontal {
				sx = width - 1 - x
			} else {
				sy = height - 1 - y
			}
			result.Set(x, y, pixels.At(bounds.Min.X+sx, bounds.Min.Y+sy))
		}
	}
	return p.encode(ctx, result, outputFormat(format), 0)
}

func (p *Provider) Rotate(ctx context.Context, input []byte, options bondimage.RotateOptions) ([]byte, error) {
	if math.IsNaN(options.Angle) || math.IsInf(options.Angle, 0) {
		return nil, bondimage.ErrInput
	}
	background, err := parseColor(options.Background)
	if err != nil {
		return nil, err
	}
	pixels, format, err := decode(ctx, input)
	if err != nil {
		return nil, err
	}
	result, err := rotate(ctx, pixels, options.Angle, background)
	if err != nil {
		return nil, err
	}
	return p.encode(ctx, result, outputFormat(format), 0)
}
