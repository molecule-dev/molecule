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
	"unicode"

	qrcode "github.com/skip2/go-qrcode"

	"github.com/molecule-dev/molecule/go/core/twofactor"
)

var encoding = base32.StdEncoding.WithPadding(base32.NoPadding)

// Older authenticator enrollments used 80-bit secrets.
const minimumStoredSecretBytes = 10

// Provider is compatible with the default Molecule authenticator settings.
type Provider struct{}

var _ twofactor.Provider = Provider{}
var _ twofactor.DetailedVerifier = Provider{}

// GenerateSecret returns a freshly generated 160-bit base32 secret.
func (Provider) GenerateSecret() string {
	raw := [20]byte{}
	rand.Read(raw[:])
	return encoding.EncodeToString(raw[:])
}

// URLs builds the standard authenticator URI and QR image.
func (Provider) URLs(service, user, secret string) (twofactor.URLs, error) {
	labels := strings.ReplaceAll(encodeURIComponent(service)+":"+encodeURIComponent(user), "%3A", ":")
	keyURL := "otpauth://totp/" + labels + "?secret=" + encodeURIComponent(secret) + "&issuer=" + encodeURIComponent(service)
	image, err := qrcode.Encode(keyURL, qrcode.Medium, 256)
	if err != nil {
		return twofactor.URLs{}, err
	}
	return twofactor.URLs{KeyURL: keyURL, QRImageURL: "data:image/png;base64," + base64.StdEncoding.EncodeToString(image)}, nil
}

var uriComponent = strings.NewReplacer("+", "%20", "%21", "!", "%27", "'", "%28", "(", "%29", ")", "%2A", "*")

func encodeURIComponent(value string) string { return uriComponent.Replace(url.QueryEscape(value)) }

// Verify accepts a six-digit grouped or ungrouped code from the current step,
// two prior steps, or one future step, subject to the replay cutoff.
func (p Provider) Verify(secret, token string, now time.Time, after int64) twofactor.Result {
	result, _ := p.VerifyWithOptions(twofactor.VerifyParams{Secret: secret, Token: token, Now: now, AfterTimeStep: &after})
	return result
}

// VerifyWithOptions exposes the user-facing rejection class and a separate
// error when the stored credential cannot be used.
func (Provider) VerifyWithOptions(params twofactor.VerifyParams) (twofactor.Result, error) {
	token := strings.Map(func(r rune) rune {
		if unicode.IsSpace(r) || r == '\uFEFF' {
			return -1
		}
		return r
	}, params.Token)
	if len(token) != 6 || strings.IndexFunc(token, func(r rune) bool { return r < '0' || r > '9' }) >= 0 {
		return twofactor.Result{Reason: twofactor.Format}, nil
	}
	if len(params.Secret) > 512 {
		return twofactor.Result{}, twofactor.ErrInvalidSecret
	}
	secret := strings.ToUpper(params.Secret)
	if strings.IndexFunc(secret, func(r rune) bool { return (r < 'A' || r > 'Z') && (r < '2' || r > '7') }) >= 0 {
		return twofactor.Result{}, twofactor.ErrInvalidSecret
	}
	key, err := encoding.DecodeString(secret)
	if err != nil || len(key) < minimumStoredSecretBytes {
		return twofactor.Result{}, twofactor.ErrInvalidSecret
	}
	tolerance := twofactor.Tolerance{Past: 60 * time.Second, Future: 30 * time.Second}
	if params.EpochTolerance != nil {
		tolerance = *params.EpochTolerance
	}
	if tolerance.Past < 0 || tolerance.Future < 0 || tolerance.Past > 10*time.Minute || tolerance.Future > 10*time.Minute {
		return twofactor.Result{}, twofactor.ErrInvalidTolerance
	}
	now := params.Now
	if now.IsZero() {
		now = time.Now()
	}
	current := now.Unix() / 30
	minStep := max(0, now.Add(-tolerance.Past).Unix()/30)
	maxStep := now.Add(tolerance.Future).Unix() / 30
	var reason twofactor.Reason
	match := func(step int64) bool {
		if subtle.ConstantTimeCompare([]byte(code(key, step)), []byte(token)) != 1 {
			return false
		}
		if params.AfterTimeStep != nil && step <= *params.AfterTimeStep {
			reason = twofactor.Replay
			return false
		}
		return true
	}
	for step := current; step >= minStep && step <= maxStep; step-- {
		if match(step) {
			return twofactor.Result{Valid: true, TimeStep: step}, nil
		}
	}
	for step := max(minStep, current+1); step <= maxStep; step++ {
		if match(step) {
			return twofactor.Result{Valid: true, TimeStep: step}, nil
		}
	}
	return twofactor.Result{Reason: reason}, nil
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
