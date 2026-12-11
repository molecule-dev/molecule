package billingroutes

import "github.com/molecule-dev/molecule/go/core/secrets"

// SecretDefinitions declares the Stripe credential used by the billing routes.
func SecretDefinitions() []secrets.Definition {
	return []secrets.Definition{{
		Key:         "STRIPE_SECRET_KEY",
		Description: "Stripe secret key — Stripe Dashboard → Developers → API keys; use the sk_test_ key in test mode, sk_live_ in production.",
		HelpURL:     "https://dashboard.stripe.com/apikeys",
		Example:     "sk_test_...",
	}}
}
