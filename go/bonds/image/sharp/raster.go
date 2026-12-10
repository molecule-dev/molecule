package sharp

import (
	"context"
	"fmt"

	"github.com/molecule-dev/molecule/go/core/image"
	"github.com/molecule-dev/molecule/go/internal/imagewire"
)

var _ image.RasterCodec = (*Provider)(nil)

func (p *Provider) Decode(ctx context.Context, input []byte) (image.RawImage, error) {
	metadata, err := p.processingMetadata(ctx, input)
	if err != nil {
		return image.RawImage{}, err
	}
	args := append(limits(), source(image.Format(metadata.Format)), "-colorspace", "sRGB", "-alpha", "on", "-depth", "8", "rgba:-")
	return p.readRaster(ctx, args, input, metadata.Width, metadata.Height)
}

func (p *Provider) Encode(ctx context.Context, raw image.RawImage, format image.Format, quality int) ([]byte, error) {
	if !validRaster(raw) || quality < 0 || quality > 100 {
		return nil, image.ErrInput
	}
	if format != image.PNG && format != image.JPEG && format != image.WebP {
		return nil, image.ErrUnsupported
	}
	if quality == 0 {
		quality = p.defaultQuality(format)
	}
	args := append(withoutMetadata(rasterArgs(raw)), p.encodingOptions(format, quality)...)
	if mode := interlaceMode(format); p.progressive && mode != "" {
		args = append(args, "-interlace", mode)
	}
	args = append(args, string(format)+":-")
	encoded, err := p.run(ctx, p.magick, args, raw.Data, maxOutput)
	if err != nil {
		return nil, err
	}
	if imagewire.Detect(encoded) != format {
		return nil, ErrCodec
	}
	return encoded, nil
}

func (p *Provider) ResizeRaw(ctx context.Context, raw image.RawImage, width, height int) (image.RawImage, error) {
	if !validRaster(raw) || !dimension(width, height) {
		return image.RawImage{}, image.ErrInput
	}
	args := append(rasterArgs(raw), "-resize", fmt.Sprintf("%dx%d!", width, height), "-depth", "8", "rgba:-")
	return p.readRaster(ctx, args, raw.Data, width, height)
}

func (p *Provider) readRaster(ctx context.Context, args []string, input []byte, width, height int) (image.RawImage, error) {
	size := width * height * 4
	data, err := p.run(ctx, p.magick, args, input, size)
	if err != nil {
		return image.RawImage{}, err
	}
	if len(data) != size {
		return image.RawImage{}, ErrCodec
	}
	return image.RawImage{Width: width, Height: height, Data: data}, nil
}

func rasterArgs(raw image.RawImage) []string {
	return append(limits(), "-size", fmt.Sprintf("%dx%d", raw.Width, raw.Height), "-depth", "8", "rgba:-")
}

func validRaster(raw image.RawImage) bool {
	return dimension(raw.Width, raw.Height) && len(raw.Data) == raw.Width*raw.Height*4
}
