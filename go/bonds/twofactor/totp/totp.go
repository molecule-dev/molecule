// Package totp implements standard authenticator-app TOTP and QR enrollment.
package totp

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha1"
	"crypto/subtle"
	"encoding/base32"
	"encoding/base64"
	"encoding/binary"
	"fmt"
	"net/url"
	"strings"
	"time"

	qrcode "github.com/skip2/go-qrcode"

	"github.com/molecule-dev/molecule/go/core/twofactor"
)

var encoding = base32.StdEncoding.WithPadding(base32.NoPadding)

// Provider is compatible with the default Molecule authenticator settings.
type Provider struct{}

var _ twofactor.Provider = Provider{}

// GenerateSecret returns a freshly generated 160-bit base32 secret.
func (Provider) GenerateSecret() string {
	raw := [20]byte{}
	rand.Read(raw[:])
	return encoding.EncodeToString(raw[:])
}

// URLs builds the standard authenticator URI and QR image.
func (Provider) URLs(service, user, secret string) (twofactor.URLs, error) {
	parameters := url.Values{"secret": {secret}, "issuer": {service}}
	keyURL := (&url.URL{Scheme: "otpauth", Host: "totp", Path: "/" + service + ":" + user, RawQuery: parameters.Encode()}).String()
	image, err := qrcode.Encode(keyURL, qrcode.Medium, 256)
	if err != nil {
		return twofactor.URLs{}, err
	}
	return twofactor.URLs{KeyURL: keyURL, QRImageURL: "data:image/png;base64," + base64.StdEncoding.EncodeToString(image)}, nil
}

// Verify accepts a six-digit grouped or ungrouped code from the current step,
// two prior steps, or one future step, subject to the replay cutoff.
func (Provider) Verify(secret, token string, now time.Time, after int64) twofactor.Result {
	token = strings.Join(strings.Fields(token), "")
	if len(token) != 6 || strings.IndexFunc(token, func(r rune) bool { return r < '0' || r > '9' }) >= 0 {
		return twofactor.Result{}
	}
	key, err := encoding.DecodeString(secret)
	if err != nil || len(key) == 0 {
		return twofactor.Result{}
	}
	period := now.Unix() / 30
	for _, offset := range []int64{0, -1, -2, 1} {
		step := period + offset
		if step > after && subtle.ConstantTimeCompare([]byte(code(key, step)), []byte(token)) == 1 {
			return twofactor.Result{Valid: true, TimeStep: step}
		}
	}
	return twofactor.Result{}
}

func code(key []byte, step int64) string {
	value := [8]byte{}
	binary.BigEndian.PutUint64(value[:], uint64(step))
	mac := hmac.New(sha1.New, key) // Authenticator apps default to HMAC-SHA-1.
	mac.Write(value[:])
	digest := mac.Sum(nil)
	offset := digest[len(digest)-1] & 15
	value32 := binary.BigEndian.Uint32(digest[offset:offset+4]) & 0x7fffffff
	return fmt.Sprintf("%06d", value32%1_000_000)
}
