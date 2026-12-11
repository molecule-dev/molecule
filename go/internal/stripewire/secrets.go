package stripewire

import "github.com/molecule-dev/molecule/go/core/secrets"

// SecretKeyDefinition is shared by all Stripe applications in a registry.
func SecretKeyDefinition() secrets.Definition {
	required := true
	return secrets.Definition{
		Key:         "STRIPE_SECRET_KEY",
		Description: "Stripe secret key — Stripe Dashboard → Developers → API keys; use the sk_test_ key in test mode, sk_live_ in production.",
		HelpURL:     "https://dashboard.stripe.com/apikeys",
		Required:    &required,
		Example:     "sk_test_...",
	}
}
