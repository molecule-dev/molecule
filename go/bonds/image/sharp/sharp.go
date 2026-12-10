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
	return p.resize(ctx, input, options, true)
}

func (p *Provider) resize(ctx context.Context, input []byte, options bondimage.ResizeOptions, orient bool) ([]byte, error) {
	if options.Width < 0 || options.Height < 0 || options.Width > maxDimension || options.Height > maxDimension ||
		options.Width > 0 && options.Height > 0 && !dimension(options.Width, options.Height) {
		return nil, bondimage.ErrInput
	}
	if options.Fit == "" {
		options.Fit = bondimage.Cover
	}
	metadata, err := p.processingMetadata(ctx, input)
	if err != nil {
		return nil, err
	}
	var operations []string
	if orient {
		operations = append(operations, "-auto-orient")
		if metadata.Orientation != nil && *metadata.Orientation >= 5 {
			metadata.Width, metadata.Height = metadata.Height, metadata.Width
		}
	}
	strip := p.stripMetadata || !orient
	if options.Width == 0 && options.Height == 0 {
		if strip {
			operations = withoutMetadata(operations)
		}
		return p.transform(ctx, input, metadata, bondimage.Format(metadata.Format), 0, operations...)
	}
	if options.Background == "" && options.Fit == bondimage.Contain {
		options.Background = "#000000"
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
	operations = append(operations, "-resize", geometry)
	operations = append(operations, extent...)
	if strip {
		operations = withoutMetadata(operations)
	}
	return p.transform(ctx, input, metadata, bondimage.Format(metadata.Format), 0, operations...)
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
	metadata, err := p.processingMetadata(ctx, input)
	if err != nil {
		return nil, err
	}
	if options.Left > metadata.Width-options.Width || options.Top > metadata.Height-options.Height {
		return nil, bondimage.ErrInput
	}
	notation := fmt.Sprintf("%dx%d+%d+%d", options.Width, options.Height, options.Left, options.Top)
	return p.transform(ctx, input, metadata, bondimage.Format(metadata.Format), 0, withoutMetadata([]string{"-crop", notation, "+repage"})...)
}

func (p *Provider) Convert(ctx context.Context, input []byte, format bondimage.Format, quality int) ([]byte, error) {
	if format == "" {
		return nil, bondimage.ErrUnsupported
	}
	metadata, err := p.processingMetadata(ctx, input)
	if err != nil {
		return nil, err
	}
	operations := withoutMetadata(nil)
	if mode := interlaceMode(format); p.progressive && mode != "" {
		operations = append(operations, "-interlace", mode)
	}
	return p.transform(ctx, input, metadata, format, quality, operations...)
}

func (p *Provider) Thumbnail(ctx context.Context, input []byte, size int) ([]byte, error) {
	if !dimension(size, size) {
		return nil, bondimage.ErrInput
	}
	return p.resize(ctx, input, bondimage.ResizeOptions{Width: size, Height: size, Fit: bondimage.Cover}, false)
}

func (p *Provider) Optimize(ctx context.Context, input []byte, options bondimage.OptimizeOptions) ([]byte, error) {
	if options.Quality < 0 || options.Quality > 100 {
		return nil, bondimage.ErrInput
	}
	metadata, err := p.processingMetadata(ctx, input)
	if err != nil {
		return nil, err
	}
	format := options.Format
	if format == "" {
		format = bondimage.Format(metadata.Format)
	}
	operations := []string{"-auto-orient"}
	strip := p.stripMetadata
	if options.StripMetadata != nil {
		strip = *options.StripMetadata
	}
	if strip {
		operations = withoutMetadata(operations)
	} else if format == bondimage.AVIF {
		return nil, bondimage.ErrUnsupported
	}
	mode := interlaceMode(format)
	if options.Progressive && mode == "" {
		return nil, bondimage.ErrUnsupported
	}
	if mode != "" && (options.Progressive || p.progressive) {
		operations = append(operations, "-interlace", mode)
	}
	return p.transform(ctx, input, metadata, format, options.Quality, operations...)
}

func interlaceMode(format bondimage.Format) string {
	switch format {
	case bondimage.JPEG:
		return "Plane"
	case bondimage.PNG:
		return "PNG"
	default:
		return ""
	}
}

func withoutMetadata(operations []string) []string {
	// ImageMagick can retain the decoded orientation when it removes profiles.
	return append(operations, "-strip", "-orient", "Undefined")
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
	if options.Background == "" {
		options.Background = "#000000"
	}
	background, err := colorArgument(options.Background)
	if err != nil {
		return nil, err
	}
	metadata, err := p.processingMetadata(ctx, input)
	if err != nil {
		return nil, err
	}
	angle := math.Mod(options.Angle, 360)
	operations := []string{"-background", background, "-rotate", strconv.FormatFloat(angle, 'f', -1, 64)}
	if math.Mod(angle, 90) != 0 {
		// ImageMagick includes a filter border. Sharp rounds the rotated image's bounds.
		sin, cos := math.Sincos(angle * math.Pi / 180)
		w, h := float64(metadata.Width), float64(metadata.Height)
		width := int(math.Round(w*math.Abs(cos) + h*math.Abs(sin)))
		height := int(math.Round(w*math.Abs(sin) + h*math.Abs(cos)))
		if !dimension(width, height) {
			return nil, bondimage.ErrInput
		}
		operations = append(operations, "+repage", "-gravity", "center", "-extent", sizeArgument(width, height))
	}
	return p.transform(ctx, input, metadata, bondimage.Format(metadata.Format), 0, withoutMetadata(operations)...)
}

func (p *Provider) Flip(ctx context.Context, input []byte) ([]byte, error) {
	return p.withSourceFormat(ctx, input, "-flip")
}
func (p *Provider) Flop(ctx context.Context, input []byte) ([]byte, error) {
	return p.withSourceFormat(ctx, input, "-flop")
}

func (p *Provider) withSourceFormat(ctx context.Context, input []byte, operations ...string) ([]byte, error) {
	metadata, err := p.processingMetadata(ctx, input)
	if err != nil {
		return nil, err
	}
	return p.transform(ctx, input, metadata, bondimage.Format(metadata.Format), 0, withoutMetadata(operations)...)
}
