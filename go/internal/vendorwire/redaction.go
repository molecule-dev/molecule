package vendorwire

import (
	"net/url"
	"strings"
)

// RedactQueryParameter replaces a credential parameter and removes URL user information.
func RedactQueryParameter(raw, name string) string {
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
		if hasValue && strings.EqualFold(decoded, name) {
			query[index] = key + "=REDACTED"
		}
	}
	parsed.RawQuery = strings.Join(query, "&")
	return parsed.String()
}
