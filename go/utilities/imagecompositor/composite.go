// Package imagecompositor flattens layered documents into encoded raster images.
package imagecompositor

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"image/color"
	"math"
	"reflect"
	"slices"

	bondimage "github.com/molecule-dev/molecule/go/core/image"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const maxPixels = 16 << 20
const maxLayers = 128
const maxLayerPixels = 128 << 20

var (
	ErrInvalid            = errors.New("invalid layered image")
	ErrMissingRasterCodec = errors.New("bonded image provider does not expose a raster codec")
)

type Format = bondimage.Format

const (
	PNG  = bondimage.PNG
	JPEG = bondimage.JPEG
	WebP = bondimage.WebP
)

type BlendMode string

const (
	Normal   BlendMode = "normal"
	Multiply BlendMode = "multiply"
	Screen   BlendMode = "screen"
	Overlay  BlendMode = "overlay"
)

type Position struct {
	X, Y          float64
	Width, Height *int
}

type GradientStop struct {
	Offset float64
	Color  string
}

type Gradient struct {
	Type           string
	X0, Y0, X1, Y1 float64
	CX, CY, R      float64
	Stops          []GradientStop
}

type Mask struct {
	Width, Height int
	Data          []byte
}

type Layer struct {
	Kind      string
	Position  Position
	Opacity   *float64
	BlendMode BlendMode
	Mask      *Mask
	Source    []byte
	Color     string
	Gradient  *Gradient
}

type Document struct {
	Width, Height int
	Background    string
	Layers        []Layer
}

type Resize struct{ Width, Height *int }

type Options struct {
	Format  Format
	Quality int
	Resize  *Resize
}

type RawImage = bondimage.RawImage
type RasterCodec = bondimage.RasterCodec

// IsRasterCodec detects providers with the codec capability and a usable value.
func IsRasterCodec(value any) bool {
	codec, ok := value.(RasterCodec)
	if !ok {
		return false
	}
	codecValue := reflect.ValueOf(codec)
	switch codecValue.Kind() {
	case reflect.Chan, reflect.Func, reflect.Map, reflect.Pointer, reflect.Slice:
		return !codecValue.IsNil()
	default:
		return true
	}
}

func GetRasterCodec(registry *bond.Registry) (RasterCodec, error) {
	provider, err := bondimage.GetProvider(registry)
	if err != nil {
		return nil, err
	}
	codec, ok := provider.(RasterCodec)
	if !ok {
		return nil, ErrMissingRasterCodec
	}
	return codec, nil
}

func CompositeImage(ctx context.Context, document Document, options Options, registry *bond.Registry, codec RasterCodec) ([]byte, error) {
	if codec == nil {
		var err error
		codec, err = GetRasterCodec(registry)
		if err != nil {
			return nil, err
		}
	} else if !IsRasterCodec(codec) {
		return nil, ErrMissingRasterCodec
	}
	format := options.Format
	if format == "" {
		format = PNG
	}
	if ContentTypeForFormat(format) == "" || options.Quality < 0 || options.Quality > 100 {
		return nil, ErrInvalid
	}
	flat, err := CompositeRGBA(ctx, document, codec)
	if err != nil {
		return nil, err
	}
	if options.Resize != nil {
		width, height := valueOr(options.Resize.Width, flat.Width), valueOr(options.Resize.Height, flat.Height)
		if !validDimensions(width, height) {
			return nil, ErrInvalid
		}
		if width != flat.Width || height != flat.Height {
			flat, err = codec.ResizeRaw(ctx, flat, width, height)
			if err != nil {
				return nil, err
			}
			if !validRaw(flat) || flat.Width != width || flat.Height != height {
				return nil, ErrInvalid
			}
		}
	}
	return codec.Encode(ctx, flat, format, options.Quality)
}

func CompositeRGBA(ctx context.Context, document Document, codec RasterCodec) (RawImage, error) {
	if err := ctx.Err(); err != nil {
		return RawImage{}, err
	}
	if !validDimensions(document.Width, document.Height) || len(document.Layers) > maxLayers {
		return RawImage{}, ErrInvalid
	}
	if codec != nil && !IsRasterCodec(codec) {
		return RawImage{}, ErrMissingRasterCodec
	}
	base := newRaw(document.Width, document.Height)
	fill(base, cssColor(document.Background))
	remaining := maxLayerPixels
	for i, layer := range document.Layers {
		if err := ctx.Err(); err != nil {
			return RawImage{}, err
		}
		raw, err := rasterize(ctx, layer, codec, remaining)
		if err == nil && raw.Width != 0 {
			remaining -= raw.Width * raw.Height
			err = paint(ctx, base, raw, layer)
		}
		if err != nil {
			return RawImage{}, fmt.Errorf("layer %d: %w", i, err)
		}
	}
	return base, nil
}

func rasterize(ctx context.Context, layer Layer, codec RasterCodec, available int) (RawImage, error) {
	var source RawImage
	if layer.Kind == "image" {
		if codec == nil {
			return RawImage{}, ErrMissingRasterCodec
		}
		var err error
		source, err = codec.Decode(ctx, layer.Source)
		if err != nil {
			return RawImage{}, err
		}
		if !validRaw(source) {
			return RawImage{}, ErrInvalid
		}
	}
	width := valueOr(layer.Position.Width, source.Width)
	height := valueOr(layer.Position.Height, source.Height)
	if width <= 0 || height <= 0 {
		return RawImage{}, nil
	}
	if !validDimensions(width, height) || width*height > available {
		return RawImage{}, ErrInvalid
	}
	switch layer.Kind {
	case "image":
		if width == source.Width && height == source.Height {
			return source, nil
		}
		resized, err := codec.ResizeRaw(ctx, source, width, height)
		if err != nil {
			return RawImage{}, err
		}
		if !validRaw(resized) || resized.Width != width || resized.Height != height {
			return RawImage{}, ErrInvalid
		}
		return resized, nil
	case "fill":
		raw := newRaw(width, height)
		fill(raw, cssColor(layer.Color))
		return raw, nil
	case "gradient":
		return rasterizeGradient(ctx, width, height, layer.Gradient)
	default:
		return RawImage{}, ErrInvalid
	}
}

func paint(ctx context.Context, base, raw RawImage, layer Layer) error {
	position := layer.Position
	opacity, mode := valueOr(layer.Opacity, 1), layer.BlendMode
	if !finite(position.X, position.Y, opacity) {
		return ErrInvalid
	}
	if mode == "" {
		mode = Normal
	}
	if mode != Normal && mode != Multiply && mode != Screen && mode != Overlay {
		return ErrInvalid
	}
	if layer.Mask != nil && (!validDimensions(layer.Mask.Width, layer.Mask.Height) || len(layer.Mask.Data) != layer.Mask.Width*layer.Mask.Height) {
		return ErrInvalid
	}
	// Test distant layers before converting user-controlled coordinates to ints.
	x, y := math.Floor(position.X+0.5), math.Floor(position.Y+0.5)
	if x >= float64(base.Width) || x <= -float64(raw.Width) || y >= float64(base.Height) || y <= -float64(raw.Height) {
		return nil
	}
	dx, dy := int(x), int(y)
	for py := max(0, dy); py < min(base.Height, dy+raw.Height); py++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		for px := max(0, dx); px < min(base.Width, dx+raw.Width); px++ {
			sx, sy := px-dx, py-dy
			dest, source := 4*(py*base.Width+px), 4*(sy*raw.Width+sx)
			sample := readPixel(raw.Data[source:])
			if mask := layer.Mask; mask != nil {
				mx, my := sx*mask.Width/raw.Width, sy*mask.Height/raw.Height
				sample.A = roundByte(float64(sample.A) * float64(mask.Data[my*mask.Width+mx]) / 255)
			}
			composePixel(mode, opacity, base.Data[dest:dest+4], sample)
		}
	}
	return nil
}

func rasterizeGradient(ctx context.Context, width, height int, gradient *Gradient) (RawImage, error) {
	if gradient == nil || len(gradient.Stops) > 256 || !finite(gradient.X0, gradient.Y0, gradient.X1, gradient.Y1, gradient.CX, gradient.CY, gradient.R) ||
		gradient.Type != "linear" && gradient.Type != "radial" {
		return RawImage{}, ErrInvalid
	}
	type stop struct {
		offset float64
		color  color.NRGBA
	}
	stops := make([]stop, 0, len(gradient.Stops))
	for _, node := range gradient.Stops {
		if !finite(node.Offset) {
			return RawImage{}, ErrInvalid
		}
		stops = append(stops, stop{bounded(node.Offset, 1), cssColor(node.Color)})
	}
	slices.SortStableFunc(stops, func(a, b stop) int { return cmp.Compare(a.offset, b.offset) })
	raw := newRaw(width, height)
	if len(stops) == 0 {
		return raw, nil
	}
	sample := gradientSampler(*gradient, float64(width), float64(height))
	for y := range height {
		if err := ctx.Err(); err != nil {
			return RawImage{}, err
		}
		for x := range width {
			offset := sample(float64(x), float64(y))
			selected := stops[0].color
			if offset > stops[0].offset {
				selected = stops[len(stops)-1].color
				if offset < stops[len(stops)-1].offset {
					index, _ := slices.BinarySearchFunc(stops, offset, func(s stop, offset float64) int { return cmp.Compare(s.offset, offset) })
					lo, hi := stops[index-1], stops[index]
					selected = LerpRGBA(lo.color, hi.color, (offset-lo.offset)/(hi.offset-lo.offset))
				}
			}
			writePixel(raw.Data[4*(y*width+x):], selected)
		}
	}
	return raw, nil
}

func gradientSampler(g Gradient, w, h float64) func(float64, float64) float64 {
	if g.Type == "linear" {
		x0, y0 := g.X0*w, g.Y0*h
		dx, dy := g.X1*w-x0, g.Y1*h-y0
		length := math.Hypot(dx, dy)
		if length == 0 || !finite(length) {
			return func(float64, float64) float64 { return 0 }
		}
		return func(x, y float64) float64 { return bounded(((x-x0)*(dx/length)+(y-y0)*(dy/length))/length, 1) }
	}
	cx, cy, radius := g.CX*w, g.CY*h, g.R*max(w, h)
	if radius <= 0 || !finite(cx, cy, radius) {
		return func(float64, float64) float64 { return 1 }
	}
	return func(x, y float64) float64 { return bounded(math.Hypot(x-cx, y-cy)/radius, 1) }
}

func valueOr[T any](value *T, fallback T) T {
	if value != nil {
		return *value
	}
	return fallback
}

func validDimensions(width, height int) bool {
	return width > 0 && width <= 8192 && height > 0 && height <= 8192 && width <= maxPixels/height
}

func validRaw(raw RawImage) bool {
	return validDimensions(raw.Width, raw.Height) && len(raw.Data) == raw.Width*raw.Height*4
}

func newRaw(width, height int) RawImage {
	return RawImage{Width: width, Height: height, Data: make([]byte, width*height*4)}
}

func fill(raw RawImage, pixel color.NRGBA) {
	if pixel != (color.NRGBA{}) {
		for offset := 0; offset < len(raw.Data); offset += 4 {
			writePixel(raw.Data[offset:], pixel)
		}
	}
}

func writePixel(dst []byte, pixel color.NRGBA) {
	dst[0], dst[1], dst[2], dst[3] = pixel.R, pixel.G, pixel.B, pixel.A
}

func readPixel(src []byte) color.NRGBA {
	return color.NRGBA{R: src[0], G: src[1], B: src[2], A: src[3]}
}
