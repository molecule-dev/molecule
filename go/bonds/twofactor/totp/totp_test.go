package totp_test

import (
	"bytes"
	"encoding/base32"
	"encoding/base64"
	"image/png"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/twofactor/totp"
)

func TestTOTPContract(t *testing.T) {
	p := totp.Provider{}
	// RFC 6238 test vector at Unix time 59, using six output digits.
	secret := base32.StdEncoding.WithPadding(base32.NoPadding).EncodeToString([]byte("12345678901234567890"))
	if result := p.Verify(secret, "287 082", time.Unix(59, 0), -1); !result.Valid || result.TimeStep != 1 {
		t.Fatal("RFC 6238 input was not accepted")
	}
	for _, code := range []string{"287082", "123", "abcdef"} {
		if p.Verify(secret, code, time.Unix(59, 0), 1).Valid {
			t.Fatal("replayed or malformed code accepted")
		}
	}
	if p.Verify(secret, "287082", time.Unix(120, 0), -1).Valid {
		t.Fatal("code accepted beyond the default window")
	}
	fresh := p.GenerateSecret()
	if fresh == p.GenerateSecret() || len(fresh) != 32 {
		t.Fatal("generated secrets must have independent entropy")
	}
	urls, err := p.URLs("Go App", "go@example.test", fresh)
	if err != nil {
		t.Fatal(err)
	}
	key, err := url.Parse(urls.KeyURL)
	if err != nil || key.Scheme != "otpauth" || key.Host != "totp" ||
		key.Query().Get("secret") != fresh || key.Query().Get("issuer") != "Go App" {
		t.Fatal("invalid authenticator URI")
	}
	data, ok := strings.CutPrefix(urls.QRImageURL, "data:image/png;base64,")
	if !ok {
		t.Fatal("missing QR image data URL")
	}
	decoded, err := base64.StdEncoding.DecodeString(data)
	if err != nil {
		t.Fatal("invalid QR image encoding")
	}
	if _, err = png.Decode(bytes.NewReader(decoded)); err != nil {
		t.Fatal("invalid QR image")
	}
}
