package vendorwire

import (
	"os"
	"strings"
)

// ScopedAPIKey resolves configuration without passing deployment credentials
// to a caller-supplied endpoint or HTTP transport.
func ScopedAPIKey(base, deployment, explicit, envKey string, customTransport bool) (string, string) {
	deployment = strings.TrimRight(deployment, "/")
	base = strings.TrimRight(base, "/")
	if base == "" {
		base = deployment
	}
	if explicit == "" && !customTransport && base == deployment {
		explicit = os.Getenv(envKey)
	}
	return base, explicit
}
