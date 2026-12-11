// Package templating defines reusable rendering and template registration.
package templating

import (
	"context"
	"errors"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "templating"

var ErrUnbonded = errors.New("template provider is not configured")

type Helper func(...any) string

type Compiled struct {
	ID      string `json:"id"`
	Source  string `json:"source"`
	Runtime any    `json:"-"`
}

type RenderOptions struct {
	Escape   *bool
	Helpers  map[string]Helper
	Partials map[string]string
}

type Config struct {
	Escape        *bool  `json:"escape,omitempty"`
	TemplateDir   string `json:"templateDir,omitempty"`
	FileExtension string `json:"fileExtension,omitempty"`
}

type Provider interface {
	Render(context.Context, string, map[string]any, RenderOptions) (string, error)
	Compile(context.Context, string) (Compiled, error)
	RenderCompiled(context.Context, Compiled, map[string]any) (string, error)
	RegisterHelper(string, Helper) error
	RegisterPartial(string, string) error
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

func Render(ctx context.Context, registry *bond.Registry, source string, data map[string]any, options RenderOptions) (string, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return "", err
	}
	return provider.Render(ctx, source, data, options)
}

func Compile(ctx context.Context, registry *bond.Registry, source string) (Compiled, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return Compiled{}, err
	}
	return provider.Compile(ctx, source)
}

func RenderCompiled(ctx context.Context, registry *bond.Registry, compiled Compiled, data map[string]any) (string, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return "", err
	}
	return provider.RenderCompiled(ctx, compiled, data)
}

func RegisterHelper(registry *bond.Registry, name string, helper Helper) error {
	provider, err := GetProvider(registry)
	if err != nil {
		return err
	}
	return provider.RegisterHelper(name, helper)
}

func RegisterPartial(registry *bond.Registry, name, source string) error {
	provider, err := GetProvider(registry)
	if err != nil {
		return err
	}
	return provider.RegisterPartial(name, source)
}
