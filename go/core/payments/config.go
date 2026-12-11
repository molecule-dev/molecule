package payments

import (
	"errors"

	"github.com/molecule-dev/molecule/go/core/secrets"
)

// ConfigNotConfiguredKey identifies an operator configuration failure on the wire.
const ConfigNotConfiguredKey = "config.notConfigured"

// MissingConfiguration tags a missing setting without exposing its value.
func MissingConfiguration(key, capability string) error {
	return errors.Join(ErrProviderConfig, secrets.New(nil).NotConfigured(key, capability))
}

// ConfigNotConfigured recognizes an actionable, safe configuration error even
// when it is wrapped by a provider. The sentinel alone has no public details.
func ConfigNotConfigured(err error) (*secrets.ConfigError, bool) {
	var config *secrets.ConfigError
	ok := errors.As(err, &config) && config != nil
	return config, ok
}

// IsConfigNotConfiguredError distinguishes configuration failures from invalid
// payment proofs so a missing credential never looks like a rejected payment.
func IsConfigNotConfiguredError(err error) bool {
	_, tagged := ConfigNotConfigured(err)
	return tagged || errors.Is(err, ErrProviderConfig)
}
