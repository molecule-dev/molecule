package iex

import (
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

// SecretDefinitions describes the token required by an IEX-compatible endpoint.
func SecretDefinitions() []secrets.Definition {
	return []secrets.Definition{
		{Key: "IEX_API_KEY", Description: "Token issued by the configured IEX Cloud-compatible endpoint.", HelpURL: "https://iexcloud.io/"},
	}
}

// SanitizeURL replaces token query values before a URL is logged or displayed.
func SanitizeURL(raw string) string {
	return vendorwire.RedactQueryParameter(raw, "token")
}
