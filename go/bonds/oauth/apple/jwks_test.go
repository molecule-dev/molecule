package apple

import (
	"os"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
)

func TestAppleSigningKeysLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_OAUTH_PUBLIC") != "1" {
		t.Skip("Apple public signing key verification is opt-in")
	}
	client, err := nethttp.New(nethttp.Config{BaseURL: issuer, Timeout: 10 * time.Second, MaxResponseBytes: 512 << 10, RejectRedirects: true})
	if err != nil {
		t.Fatal("could not initialize public Apple key probe")
	}
	cache := keyCache{endpoint: issuer + "/auth/keys", http: client, clock: time.Now}
	keys, err := cache.download(t.Context())
	if err != nil || len(keys) == 0 {
		t.Fatal("Apple JWKS did not contain usable RSA verification keys")
	}
}
