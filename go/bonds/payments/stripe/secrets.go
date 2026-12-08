package stripe

import "github.com/molecule-dev/molecule/go/core/secrets"

// SecretDefinitions returns Stripe's configuration declarations for an application registry.
func SecretDefinitions() []secrets.Definition {
	return []secrets.Definition{
		{
			Key:         "STRIPE_SECRET_KEY",
			Description: "Stripe secret key. Use a test-mode key for sandbox operations and a production key for live payments.",
			HelpURL:     "https://dashboard.stripe.com/apikeys",
			Example:     "sk_test_...",
		},
		{
			Key:         "STRIPE_WEBHOOK_SECRET",
			Description: "Stripe signing secret for the /api/users/payment-notification/stripe webhook endpoint.",
			HelpURL:     "https://dashboard.stripe.com/webhooks",
			Example:     "whsec_...",
		},
	}
}
