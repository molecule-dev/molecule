// Package pdf defines the provider contract for PDF generation and editing.
package pdf

import (
	"context"
	"errors"
	"time"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "pdf"

var (
	ErrUnbonded    = errors.New("pdf provider is not configured")
	ErrUnsupported = errors.New("operation is not supported by the pdf provider")
	ErrDocument    = errors.New("invalid or unsupported pdf document")
)

type PageFormat string

const (
	A3      PageFormat = "A3"
	A4      PageFormat = "A4"
	A5      PageFormat = "A5"
	Letter  PageFormat = "Letter"
	Legal   PageFormat = "Legal"
	Tabloid PageFormat = "Tabloid"
)

type Margin struct {
	Top    string `json:"top,omitempty"`
	Right  string `json:"right,omitempty"`
	Bottom string `json:"bottom,omitempty"`
	Left   string `json:"left,omitempty"`
}

type Options struct {
	Format          PageFormat `json:"format,omitempty"`
	Landscape       bool       `json:"landscape,omitempty"`
	Margin          *Margin    `json:"margin,omitempty"`
	HeaderTemplate  string     `json:"headerTemplate,omitempty"`
	FooterTemplate  string     `json:"footerTemplate,omitempty"`
	PrintBackground bool       `json:"printBackground,omitempty"`
	Width           string     `json:"width,omitempty"`
	Height          string     `json:"height,omitempty"`
	PageRanges      string     `json:"pageRanges,omitempty"`
	Scale           float64    `json:"scale,omitempty"`
}

type WatermarkOptions struct {
	FontSize *float64 `json:"fontSize,omitempty"`
	Color    string   `json:"color,omitempty"`
	Rotation *float64 `json:"rotation,omitempty"`
	Opacity  *float64 `json:"opacity,omitempty"`
}

type RenderOptions struct {
	Format  string `json:"format,omitempty"`
	DPI     int    `json:"dpi,omitempty"`
	Pages   []int  `json:"pages,omitempty"`
	Quality int    `json:"quality,omitempty"`
}

type Metadata struct {
	PageCount        int        `json:"pageCount"`
	Title            string     `json:"title,omitempty"`
	Author           string     `json:"author,omitempty"`
	Subject          string     `json:"subject,omitempty"`
	Creator          string     `json:"creator,omitempty"`
	CreationDate     *time.Time `json:"creationDate,omitempty"`
	ModificationDate *time.Time `json:"modificationDate,omitempty"`
}

type Provider interface {
	FromHTML(context.Context, string, *Options) ([]byte, error)
	FromTemplate(context.Context, string, map[string]any, *Options) ([]byte, error)
	Merge(context.Context, [][]byte) ([]byte, error)
	AddWatermark(context.Context, []byte, string, *WatermarkOptions) ([]byte, error)
	PageCount(context.Context, []byte) (int, error)
}

type MetadataProvider interface {
	GetMetadata(context.Context, []byte) (Metadata, error)
}

type ImageProvider interface {
	ToImages(context.Context, []byte, *RenderOptions) ([][]byte, error)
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

func FromHTML(ctx context.Context, registry *bond.Registry, html string, options *Options) ([]byte, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.FromHTML(ctx, html, options)
}

func FromTemplate(ctx context.Context, registry *bond.Registry, template string, values map[string]any, options *Options) ([]byte, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.FromTemplate(ctx, template, values, options)
}

func Merge(ctx context.Context, registry *bond.Registry, documents [][]byte) ([]byte, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.Merge(ctx, documents)
}

func AddWatermark(ctx context.Context, registry *bond.Registry, document []byte, text string, options *WatermarkOptions) ([]byte, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.AddWatermark(ctx, document, text, options)
}

func PageCount(ctx context.Context, registry *bond.Registry, document []byte) (int, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return 0, err
	}
	return provider.PageCount(ctx, document)
}

func GetMetadata(ctx context.Context, registry *bond.Registry, document []byte) (Metadata, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return Metadata{}, err
	}
	if provider, ok := provider.(MetadataProvider); ok {
		return provider.GetMetadata(ctx, document)
	}
	return Metadata{}, ErrUnsupported
}

func ToImages(ctx context.Context, registry *bond.Registry, document []byte, options *RenderOptions) ([][]byte, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	if provider, ok := provider.(ImageProvider); ok {
		return provider.ToImages(ctx, document, options)
	}
	return nil, ErrUnsupported
}
