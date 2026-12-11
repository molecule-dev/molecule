package polygon

import (
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

// SecretDefinitions describes the key for the provider's data API.
func SecretDefinitions() []secrets.Definition {
	return []secrets.Definition{{Key: "POLYGON_API_KEY", Description: "API key issued in the Polygon dashboard.", HelpURL: "https://polygon.io/dashboard/api-keys"}}
}

// SanitizeURL removes API key values before logging a URL.
func SanitizeURL(raw string) string { return vendorwire.RedactQueryParameter(raw, "apiKey") }
