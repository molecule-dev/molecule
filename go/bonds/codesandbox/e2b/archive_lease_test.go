package e2b

import (
	"fmt"
	"net/url"
	"strings"
	"testing"
	"time"
)

func TestE2BSignedArchiveURLScopesReadAndRedactsSignature(t *testing.T) {
	const archive = "/tmp/go-archive.tar.gz"
	const fixtureToken = "go-envd-fixture"
	expires := time.Unix(1797000000, 0)
	for _, fixture := range []struct {
		version, user, digest string
	}{
		{"0.4.1", "", "v1_WiNyzQ3uJQc7DkOjMqdef3fTABUre8rp25ImJxNfro8"},
		{"0.3.8", "user", "v1_mhG0i48sphdR7tRvnDzhvkdmV5qbAYSEAJKDekCqEMw"},
	} {
		h := handle{provider: &Provider{config: Config{SandboxDomain: "e2b.app"}}, id: "go-fixture", guest: guest{token: fixtureToken, version: fixture.version}}
		raw, err := h.signedArchiveURL(archive, expires)
		if err != nil || strings.Contains(raw, fixtureToken) {
			t.Fatal("the read URL could not be signed without disclosing the guest credential")
		}
		parsed, err := url.Parse(raw)
		if err != nil || parsed.Scheme != "https" || parsed.Host != "49983-go-fixture.e2b.app" || parsed.Path != "/files" {
			t.Fatal("the signed archive URL targeted the wrong host or path")
		}
		query := parsed.Query()
		if query.Get("path") != archive || query.Get("signature") != fixture.digest || query.Get("signature_expiration") != "1797000000" ||
			query.Get("username") != fixture.user || query.Has("username") != (fixture.user != "") {
			t.Fatal("the E2B archive lease used an incorrect v1 read signature")
		}
		lease := &archiveLease{readURL: raw, expires: expires}
		if text := fmt.Sprintf("%v %+v %#v", lease, lease, lease); strings.Contains(text, fixture.digest) || strings.Contains(text, parsed.Host) {
			t.Fatal("stringifying an archive lease disclosed an expiring capability")
		}
	}
}
