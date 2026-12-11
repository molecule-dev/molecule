package revenuecat

import (
	"errors"

	"github.com/molecule-dev/molecule/go/core/payments"
	"github.com/molecule-dev/molecule/go/core/secrets"
)

const apiKeyEnv = "REVENUECAT_SECRET_API_KEY"
const webhookAuthorizationEnv = "REVENUECAT_WEBHOOK_AUTHORIZATION"
const webhookSigningEnv = "REVENUECAT_WEBHOOK_SIGNING_SECRET"

// SecretDefinitions describes the server-side credentials used by the provider.
func SecretDefinitions() []secrets.Definition {
	optional := false
	const dashboard = "https://app.revenuecat.com/"
	return []secrets.Definition{
		{Key: apiKeyEnv, Description: "RevenueCat secret API key from Project settings, API keys.", HelpURL: dashboard, Example: "sk_..."},
		{Key: webhookAuthorizationEnv, Description: "RevenueCat webhook Authorization header value. Configure this value or enable webhook HMAC signing in Integrations.",
			HelpURL: dashboard, Example: "Bearer ...", Required: &optional},
		{Key: webhookSigningEnv, Description: "RevenueCat signing secret from the HMAC webhook signing settings in Integrations.",
			HelpURL: dashboard, Required: &optional},
	}
}

func missingConfiguration(key, capability string) error {
	registry := secrets.New(nil)
	if err := registry.Register(SecretDefinitions()...); err != nil {
		return errors.Join(payments.ErrProviderConfig, err)
	}
	return errors.Join(payments.ErrProviderConfig, registry.NotConfigured(key, capability))
}
