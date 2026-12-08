// Package sharp supplies the Sharp image contract through local native codecs.
package sharp

import (
	"context"
	"fmt"
	"math"
	"regexp"
	"strconv"

	bondimage "github.com/molecule-dev/molecule/go/core/image"
)

func (p *Provider) Resize(ctx context.Context, input []byte, options bondimage.ResizeOptions) ([]byte, error) {
	if options.Width < 0 || options.Height < 0 || options.Width > maxDimension || options.Height > maxDimension ||
		options.Width > 0 && options.Height > 0 && !dimension(options.Width, options.Height) {
		return nil, bondimage.ErrInput
	}
	if options.Fit == "" {
		options.Fit = bondimage.Cover
	}
	metadata, err := p.GetMetadata(ctx, input)
	if err != nil {
		return nil, err
	}
	if options.Width == 0 && options.Height == 0 {
		return p.transform(ctx, input, metadata, bondimage.Format(metadata.Format), 0, "-strip")
	}
	background, err := colorArgument(options.Background)
	if err != nil {
		return nil, err
	}
	width, height := options.Width, options.Height
	geometry := sizeArgument(width, height)
	var extent []string
	switch options.Fit {
	case bondimage.Cover:
		if width > 0 && height > 0 {
			geometry += "^"
			if options.WithoutEnlargement {
				width, height = min(width, metadata.Width), min(height, metadata.Height)
			}
			extent = []string{"-gravity", "center", "-extent", sizeArgument(width, height)}
		}
	case bondimage.Contain:
		if width > 0 && height > 0 {
			extent = []string{"-background", background, "-gravity", "center", "-extent", sizeArgument(width, height)}
		}
	case bondimage.Fill:
		if width > 0 && height > 0 {
			if options.WithoutEnlargement {
				width, height = min(width, metadata.Width), min(height, metadata.Height)
			}
			geometry = sizeArgument(width, height) + "!"
		}
	case bondimage.Outside:
		if width > 0 && height > 0 {
			geometry += "^"
		}
	case bondimage.Inside:
	default:
		return nil, bondimage.ErrInput
	}
	if options.WithoutEnlargement {
		geometry += ">"
	}
	operations := append([]string{"-resize", geometry}, extent...)
	return p.transform(ctx, input, metadata, bondimage.Format(metadata.Format), 0, append(operations, "-strip")...)
}

func sizeArgument(width, height int) string {
	if width == 0 {
		return "x" + strconv.Itoa(height)
	}
	if height == 0 {
		return strconv.Itoa(width) + "x"
	}
	return fmt.Sprintf("%dx%d", width, height)
}

func (p *Provider) Crop(ctx context.Context, input []byte, options bondimage.CropOptions) ([]byte, error) {
	if !dimension(options.Width, options.Height) || options.Left < 0 || options.Top < 0 {
		return nil, bondimage.ErrInput
	}
	metadata, err := p.GetMetadata(ctx, input)
	if err != nil {
		return nil, err
	}
	if options.Left > metadata.Width-options.Width || options.Top > metadata.Height-options.Height {
		return nil, bondimage.ErrInput
	}
	notation := fmt.Sprintf("%dx%d+%d+%d", options.Width, options.Height, options.Left, options.Top)
	return p.transform(ctx, input, metadata, bondimage.Format(metadata.Format), 0, "-crop", notation, "+repage", "-strip")
}

func (p *Provider) Convert(ctx context.Context, input []byte, format bondimage.Format, quality int) ([]byte, error) {
	if format == "" {
		return nil, bondimage.ErrUnsupported
	}
	return p.Optimize(ctx, input, bondimage.OptimizeOptions{Format: format, Quality: quality})
}

func (p *Provider) Thumbnail(ctx context.Context, input []byte, size int) ([]byte, error) {
	if !dimension(size, size) {
		return nil, bondimage.ErrInput
	}
	return p.Resize(ctx, input, bondimage.ResizeOptions{Width: size, Height: size, Fit: bondimage.Cover})
}

func (p *Provider) Optimize(ctx context.Context, input []byte, options bondimage.OptimizeOptions) ([]byte, error) {
	if options.Quality < 0 || options.Quality > 100 {
		return nil, bondimage.ErrInput
	}
	metadata, err := p.GetMetadata(ctx, input)
	if err != nil {
		return nil, err
	}
	format := options.Format
	if format == "" {
		format = bondimage.Format(metadata.Format)
	}
	var operations []string
	if options.StripMetadata == nil || *options.StripMetadata {
		operations = append(operations, "-strip")
	} else if format == bondimage.AVIF {
		return nil, bondimage.ErrUnsupported
	}
	if options.Progressive {
		switch format {
		case bondimage.JPEG:
			operations = append(operations, "-interlace", "Plane")
		case bondimage.PNG:
			operations = append(operations, "-interlace", "PNG")
		default:
			return nil, bondimage.ErrUnsupported
		}
	}
	return p.transform(ctx, input, metadata, format, options.Quality, operations...)
}

var validColor = regexp.MustCompile(`^(#[a-fA-F0-9]{3,8}|[A-Za-z]{1,32}|rgba?\([0-9.,% ]{3,45}\))$`)

func colorArgument(value string) (string, error) {
	if value == "" {
		return "none", nil
	}
	if !validColor.MatchString(value) {
		return "", bondimage.ErrInput
	}
	return value, nil
}

func (p *Provider) Rotate(ctx context.Context, input []byte, options bondimage.RotateOptions) ([]byte, error) {
	if math.IsNaN(options.Angle) || math.IsInf(options.Angle, 0) {
		return nil, bondimage.ErrInput
	}
	background, err := colorArgument(options.Background)
	if err != nil {
		return nil, err
	}
	return p.withSourceFormat(ctx, input, "-background", background, "-rotate", strconv.FormatFloat(math.Mod(options.Angle, 360), 'f', -1, 64))
}

func (p *Provider) Flip(ctx context.Context, input []byte) ([]byte, error) {
	return p.withSourceFormat(ctx, input, "-flip")
}
func (p *Provider) Flop(ctx context.Context, input []byte) ([]byte, error) {
	return p.withSourceFormat(ctx, input, "-flop")
}

func (p *Provider) withSourceFormat(ctx context.Context, input []byte, operations ...string) ([]byte, error) {
	metadata, err := p.GetMetadata(ctx, input)
	if err != nil {
		return nil, err
	}
	return p.transform(ctx, input, metadata, bondimage.Format(metadata.Format), 0, append(operations, "-strip")...)
}
