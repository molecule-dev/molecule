package stripe

import (
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/stripewire"
)

// SecretDefinitions returns Stripe's configuration declarations for an application registry.
func SecretDefinitions() []secrets.Definition {
	return []secrets.Definition{
		stripewire.SecretKeyDefinition(),
		{
			Key:         "STRIPE_WEBHOOK_SECRET",
			Description: "Stripe signing secret for the /api/users/payment-notification/stripe webhook endpoint.",
			HelpURL:     "https://dashboard.stripe.com/webhooks",
			Example:     "whsec_...",
		},
	}
}
