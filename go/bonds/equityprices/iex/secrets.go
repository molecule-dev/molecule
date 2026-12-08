package iex

import (
	"net/url"
	"strings"

	"github.com/molecule-dev/molecule/go/core/secrets"
)

// SecretDefinitions describes the token required by an IEX-compatible endpoint.
func SecretDefinitions() []secrets.Definition {
	return []secrets.Definition{
		{Key: "IEX_API_KEY", Description: "Token issued by the configured IEX Cloud-compatible endpoint.", HelpURL: "https://iexcloud.io/"},
	}
}

// SanitizeURL replaces token query values before a URL is logged or displayed.
func SanitizeURL(raw string) string {
	parsed, err := url.Parse(raw)
	if err != nil {
		return "REDACTED"
	}
	parsed.User = nil
	query := strings.Split(parsed.RawQuery, "&")
	for index, field := range query {
		key, _, hasValue := strings.Cut(field, "=")
		decoded, err := url.QueryUnescape(key)
		if err != nil {
			return "REDACTED"
		}
		if hasValue && strings.EqualFold(decoded, "token") {
			query[index] = key + "=REDACTED"
		}
	}
	parsed.RawQuery = strings.Join(query, "&")
	return parsed.String()
}
