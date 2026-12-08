package ai

import (
	"errors"
	"reflect"

	"github.com/molecule-dev/molecule/go/core/i18n"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

var (
	ErrNoProvider        = errors.New("ai: no chat provider is configured")
	ErrAmbiguousProvider = errors.New("ai: multiple named providers require an explicit default")
)

// SetProvider installs the application's explicit default chat provider.
func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

// SetNamedProvider installs one provider by name without choosing a default.
func SetNamedProvider(registry *bond.Registry, name string, provider Provider) error {
	return bond.ReplaceNamed(registry, Category, name, provider)
}

// GetProvider resolves the explicit default or the only named provider.
func GetProvider(registry *bond.Registry) (Provider, bool) {
	return bond.Get[Provider](registry, Category)
}

// GetProviderByName resolves a named provider.
func GetProviderByName(registry *bond.Registry, name string) (Provider, bool) {
	return bond.GetNamed[Provider](registry, Category, name)
}

// GetAllProviders returns a snapshot of the named chat providers.
func GetAllProviders(registry *bond.Registry) (map[string]Provider, error) {
	return bond.Named[Provider](registry, Category)
}

// HasProvider checks the same selection rule as GetProvider or GetProviderByName.
func HasProvider(registry *bond.Registry, name string) bool {
	if name != "" {
		_, found := GetProviderByName(registry, name)
		return found
	}
	_, found := GetProvider(registry)
	return found
}

// RequireProvider distinguishes an unavailable provider from an ambiguous choice.
func RequireProvider(registry *bond.Registry) (Provider, error) {
	if provider, found := GetProvider(registry); found {
		return provider, nil
	}
	named, err := GetAllProviders(registry)
	if err != nil {
		return nil, err
	}
	if provider, found := GetProvider(registry); found {
		return provider, nil
	}
	translator, _ := i18n.GetProvider(registry)
	cause, key, fallback := ErrNoProvider, "ai.error.noProvider", "AI provider not configured. Bond an AI provider first."
	if len(named) > 1 {
		cause, key = ErrAmbiguousProvider, "ai.error.ambiguousProvider"
		fallback = "Multiple named AI providers are configured. Select one by name or configure a default."
	}
	return nil, providerError{cause: cause, message: i18n.Translate(translator, key, nil, i18n.Options{Fallback: fallback})}
}

type providerError struct {
	cause   error
	message string
}

func (e providerError) Error() string { return e.message }
func (e providerError) Unwrap() error { return e.cause }

// ImageInputSize identifies the model and media type for one image.
type ImageInputSize struct {
	Model     string `json:"model"`
	MediaType string `json:"mediaType"`
}

// ImageTokenEstimator supplies a documented local upper bound for one image.
type ImageTokenEstimator interface {
	EstimateImageInputTokens(ImageInputSize) (upperBound int, known bool)
}

// EstimateImageInputTokens returns a documented ceiling when the provider can
// determine one locally. Unknown estimates require the caller's existing fallback.
func EstimateImageInputTokens(provider Provider, image ImageInputSize) (upperBound int, known bool) {
	estimator, supported := provider.(ImageTokenEstimator)
	if !supported {
		return 0, false
	}
	value := reflect.ValueOf(estimator)
	switch value.Kind() {
	case reflect.Chan, reflect.Func, reflect.Map, reflect.Pointer, reflect.Slice:
		if value.IsNil() {
			return 0, false
		}
	}
	bound, known := estimator.EstimateImageInputTokens(image)
	if !known || bound < 0 {
		return 0, false
	}
	return bound, true
}
