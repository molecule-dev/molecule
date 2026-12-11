package alphavantage

import (
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

// SecretDefinitions describes the key for the provider's data API.
func SecretDefinitions() []secrets.Definition {
	return []secrets.Definition{{Key: "ALPHA_VANTAGE_API_KEY", Description: "API key issued by Alpha Vantage.", HelpURL: "https://www.alphavantage.co/support/#api-key"}}
}

// SanitizeURL removes API key values before logging a URL.
func SanitizeURL(raw string) string { return vendorwire.RedactQueryParameter(raw, "apikey") }
