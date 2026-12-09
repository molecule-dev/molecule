// Package hostedwire validates the destination and error envelope of Molecule services.
package hostedwire

import (
	"encoding/json"
	"errors"
	"net"
	"net/url"
	"slices"
	"strings"
)

var (
	ErrEndpoint = errors.New("hosted service: invalid provider URL")
	ErrHTTPS    = errors.New("hosted service: provider URL requires HTTPS outside a private network")
)

func BaseURL(raw string) (string, error) {
	u, err := url.Parse(strings.TrimRight(raw, "/"))
	if err != nil || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || u.ForceQuery {
		return "", ErrEndpoint
	}
	if u.Scheme == "https" {
		return u.String(), nil
	}
	if u.Scheme == "http" {
		host := strings.ToLower(u.Hostname())
		ip := net.ParseIP(host)
		if host == "localhost" || strings.HasSuffix(host, ".docker.internal") || ip != nil && (ip.IsLoopback() || ip.IsPrivate()) {
			return u.String(), nil
		}
	}
	return "", ErrHTTPS
}

// ErrorKey retains only stable broker and hosted-service error identifiers.
func ErrorKey(body []byte) string {
	var payload struct {
		Key string `json:"errorKey"`
	}
	if json.Unmarshal(body, &payload) != nil {
		return ""
	}
	key := payload.Key
	if len(key) > 90 || !(strings.HasPrefix(key, "broker.error.") || strings.HasPrefix(key, "hostedServices.error.")) ||
		strings.IndexFunc(key, func(c rune) bool { return !(c == '.' || c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z') }) >= 0 {
		return ""
	}
	return key
}

func knownErrorKey(body []byte, allowed []string) string {
	if len(body) > 8192 {
		return ""
	}
	if len(allowed) == 0 {
		allowed = []string{
			"hostedServices.error.invalidInput",
			"hostedServices.error.inputTooLarge",
			"hostedServices.error.tokenInvalid",
			"hostedServices.error.invalidResponse",
			"broker.error.capacityPaused",
			"broker.error.budgetExceeded",
			"broker.error.rateLimited",
			"broker.error.disabled",
			"broker.error.scopeInsufficient",
		}
	}
	var payload struct {
		Key  json.RawMessage `json:"errorKey"`
		Code json.RawMessage `json:"code"`
	}
	if json.Unmarshal(body, &payload) != nil {
		return ""
	}
	for _, value := range []json.RawMessage{payload.Key, payload.Code} {
		var key string
		if json.Unmarshal(value, &key) == nil && slices.Contains(allowed, key) {
			return key
		}
	}
	return ""
}
