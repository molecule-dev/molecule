// Package screenshots defines screenshot providers and an application-scoped accessor.
package screenshots

import (
	"context"
	"errors"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "screenshots"

var ErrUnbonded = errors.New("screenshot provider is not configured")

type Format string

const (
	PNG  Format = "png"
	JPEG Format = "jpeg"
)

// Source selects exactly one of a page URL and HTML markup.
type Source struct {
	URL  string `json:"url,omitempty"`
	HTML string `json:"html,omitempty"`
}

type Options struct {
	Width    int     `json:"width,omitempty"`
	Height   int     `json:"height,omitempty"`
	FullPage bool    `json:"fullPage,omitempty"`
	Format   Format  `json:"format,omitempty"`
	Quality  int     `json:"quality,omitempty"`
	Scale    float64 `json:"scale,omitempty"`
	DelayMS  int     `json:"delayMs,omitempty"`
	// TransparentBackground is supported by the native Chromium provider for PNG.
	TransparentBackground bool `json:"-"`
}

type Provider interface {
	Capture(context.Context, Source, *Options) ([]byte, error)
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

func Capture(ctx context.Context, registry *bond.Registry, source Source, options *Options) ([]byte, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.Capture(ctx, source, options)
}
