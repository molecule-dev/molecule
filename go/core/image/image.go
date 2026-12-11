// Package image defines a provider contract for working with encoded images.
package image

import (
	"context"
	"errors"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "image"

var (
	ErrUnbonded    = errors.New("image provider is not configured")
	ErrUnsupported = errors.New("image format or operation is not supported")
	ErrInput       = errors.New("invalid image or transformation parameters")
)

type Format string

const (
	JPEG Format = "jpeg"
	PNG  Format = "png"
	WebP Format = "webp"
	AVIF Format = "avif"
	GIF  Format = "gif"
	TIFF Format = "tiff"
)

type Fit string

const (
	Cover   Fit = "cover"
	Contain Fit = "contain"
	Fill    Fit = "fill"
	Inside  Fit = "inside"
	Outside Fit = "outside"
)

type ResizeOptions struct {
	Width              int    `json:"width,omitempty"`
	Height             int    `json:"height,omitempty"`
	Fit                Fit    `json:"fit,omitempty"`
	Background         string `json:"background,omitempty"`
	WithoutEnlargement bool   `json:"withoutEnlargement,omitempty"`
}

type CropOptions struct {
	Left   int `json:"left"`
	Top    int `json:"top"`
	Width  int `json:"width"`
	Height int `json:"height"`
}

type OptimizeOptions struct {
	Format        Format `json:"format,omitempty"`
	Quality       int    `json:"quality,omitempty"`
	StripMetadata *bool  `json:"stripMetadata,omitempty"`
	Progressive   bool   `json:"progressive,omitempty"`
}

type RotateOptions struct {
	Angle      float64 `json:"angle"`
	Background string  `json:"background,omitempty"`
}

type Metadata struct {
	Width       int      `json:"width"`
	Height      int      `json:"height"`
	Format      string   `json:"format"`
	Size        int      `json:"size"`
	HasAlpha    bool     `json:"hasAlpha"`
	Channels    *int     `json:"channels,omitempty"`
	Density     *float64 `json:"density,omitempty"`
	Orientation *int     `json:"orientation,omitempty"`
}

type Provider interface {
	Resize(context.Context, []byte, ResizeOptions) ([]byte, error)
	Crop(context.Context, []byte, CropOptions) ([]byte, error)
	Convert(context.Context, []byte, Format, int) ([]byte, error)
	Thumbnail(context.Context, []byte, int) ([]byte, error)
	Optimize(context.Context, []byte, OptimizeOptions) ([]byte, error)
	GetMetadata(context.Context, []byte) (Metadata, error)
}

type Rotator interface {
	Rotate(context.Context, []byte, RotateOptions) ([]byte, error)
}
type Flipper interface {
	Flip(context.Context, []byte) ([]byte, error)
}
type Flopper interface {
	Flop(context.Context, []byte) ([]byte, error)
}

func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

func GetProvider(registry *bond.Registry) (Provider, error) {
	if registry != nil {
		if provider, ok := bond.Get[Provider](registry, Category); ok {
			return provider, nil
		}
	}
	return nil, ErrUnbonded
}

func HasProvider(registry *bond.Registry) bool {
	_, err := GetProvider(registry)
	return err == nil
}

func Resize(ctx context.Context, registry *bond.Registry, input []byte, options ResizeOptions) ([]byte, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.Resize(ctx, input, options)
}

func Crop(ctx context.Context, registry *bond.Registry, input []byte, options CropOptions) ([]byte, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.Crop(ctx, input, options)
}

func Convert(ctx context.Context, registry *bond.Registry, input []byte, format Format, quality int) ([]byte, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.Convert(ctx, input, format, quality)
}

func Thumbnail(ctx context.Context, registry *bond.Registry, input []byte, size int) ([]byte, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.Thumbnail(ctx, input, size)
}

func Optimize(ctx context.Context, registry *bond.Registry, input []byte, options OptimizeOptions) ([]byte, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.Optimize(ctx, input, options)
}

func GetMetadata(ctx context.Context, registry *bond.Registry, input []byte) (Metadata, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return Metadata{}, err
	}
	return provider.GetMetadata(ctx, input)
}

func Rotate(ctx context.Context, registry *bond.Registry, input []byte, options RotateOptions) ([]byte, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	rotator, ok := provider.(Rotator)
	if !ok {
		return nil, ErrUnsupported
	}
	return rotator.Rotate(ctx, input, options)
}

func Flip(ctx context.Context, registry *bond.Registry, input []byte) ([]byte, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	flipper, ok := provider.(Flipper)
	if !ok {
		return nil, ErrUnsupported
	}
	return flipper.Flip(ctx, input)
}

func Flop(ctx context.Context, registry *bond.Registry, input []byte) ([]byte, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	flopper, ok := provider.(Flopper)
	if !ok {
		return nil, ErrUnsupported
	}
	return flopper.Flop(ctx, input)
}
