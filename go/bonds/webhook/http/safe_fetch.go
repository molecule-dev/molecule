package webhookhttp

import (
	"context"
	"net/http"
	"net/netip"
	"time"

	"github.com/molecule-dev/molecule/go/internal/publicnet"
	"github.com/molecule-dev/molecule/go/internal/webhookwire"
)

// ErrDestination reports a URL or resolved destination rejected by the public address policy.
var ErrDestination = webhookwire.ErrDestination

var safeTransport = webhookwire.NewTransport(30*time.Second, true)

// SafeFetch performs a direct HTTP or HTTPS request to a verified public address.
// Redirects are returned to the caller. The caller must close the response body.
func SafeFetch(ctx context.Context, request *http.Request) (*http.Response, error) {
	return safeTransport.Do(ctx, request)
}

// IsPrivateAddress reports whether a literal fails the public address policy.
func IsPrivateAddress(value string) bool {
	address, err := netip.ParseAddr(value)
	return err != nil || !publicnet.PublicIP(address)
}

// IsPrivateIPv4 reports whether a literal fails the public IPv4 address policy.
func IsPrivateIPv4(value string) bool {
	address, err := netip.ParseAddr(value)
	return err != nil || !address.Is4() || !publicnet.PublicIP(address)
}

// IsPrivateIPv6 reports whether a literal fails the public IPv6 address policy.
func IsPrivateIPv6(value string) bool {
	address, err := netip.ParseAddr(value)
	return err != nil || !address.Is6() || !publicnet.PublicIP(address)
}
