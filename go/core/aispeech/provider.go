package aispeech

import (
	"errors"
	"fmt"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

var (
	ErrNotConfigured = errors.New("speech: configure an ai-speech provider")
	ErrCapability    = errors.New("speech: provider has no supported speech capability")
)

// Provider identifies a configured speech implementation. Its operations are
// exposed through the individual capability interfaces.
type Provider interface {
	Name() string
}

func supported(provider Provider) bool {
	switch provider.(type) {
	case Synthesizer, VoiceSynthesizer, StreamingSynthesizer, Transcriber, StreamingTranscriber, Translator, Diarizer:
		return true
	default:
		return false
	}
}

func SetProvider(registry *bond.Registry, provider Provider) error {
	if !supported(provider) {
		return ErrCapability
	}
	return bond.Replace(registry, Category, provider)
}

func GetProvider(registry *bond.Registry) (Provider, bool) {
	if registry == nil {
		return nil, false
	}
	provider, found := bond.GetSingleton[Provider](registry, Category)
	if !found || !supported(provider) {
		return nil, false
	}
	return provider, true
}

func HasProvider(registry *bond.Registry) bool {
	_, ok := GetProvider(registry)
	return ok
}

func RequireProvider(registry *bond.Registry) (Provider, error) {
	provider, err := bond.RequireSingleton[Provider](registry, Category)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrNotConfigured, err)
	}
	if !supported(provider) {
		return nil, ErrCapability
	}
	return provider, nil
}
