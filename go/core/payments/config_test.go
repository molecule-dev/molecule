package payments

import (
	"errors"
	"fmt"
	"net/http"
	"strings"
	"testing"
)

func TestConfigurationErrors(t *testing.T) {
	_, err := NewRedirects(RedirectConfig{})
	if tagged, ok := ConfigNotConfigured(err); !ok || !strings.Contains(tagged.Error(), "APP_ORIGIN") {
		t.Fatal("the missing deployment redirect origin must have actionable details")
	}
	wrapped := fmt.Errorf("provider request: %w", MissingConfiguration("STRIPE_SECRET_KEY", "payments"))
	if !errors.Is(wrapped, ErrProviderConfig) || !IsConfigNotConfiguredError(wrapped) {
		t.Fatal("wrapped provider errors must preserve their configuration identity")
	}
	tagged, ok := ConfigNotConfigured(wrapped)
	if !ok || tagged.StatusCode() != http.StatusServiceUnavailable || tagged.ErrorKey() != ConfigNotConfiguredKey ||
		!strings.Contains(tagged.Error(), "STRIPE_SECRET_KEY") || strings.Contains(tagged.Error(), "provider request") {
		t.Fatal("the tagged response should only expose the public configuration detail")
	}
	if _, ok := ConfigNotConfigured(ErrProviderConfig); ok || !IsConfigNotConfiguredError(ErrProviderConfig) ||
		IsConfigNotConfiguredError(ErrInvalidProof) || IsConfigNotConfiguredError(nil) {
		t.Fatal("the generic sentinel, invalid proof and nil have distinct error behavior")
	}
}
