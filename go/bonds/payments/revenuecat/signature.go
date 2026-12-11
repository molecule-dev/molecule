package revenuecat

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"math"
	"strconv"
	"strings"
	"time"
)

const DefaultSignatureTolerance = 5 * time.Minute

type Signature struct {
	Timestamp string
	Digest    string
}

// ParseSignatureHeader preserves the signed timestamp text. RevenueCat uses the
// last timestamp and v1 signature fields when a field appears more than once.
func ParseSignatureHeader(header string) (Signature, bool) {
	var signature Signature
	if len(header) > 4096 {
		return signature, false
	}
	for segment := range strings.SplitSeq(header, ",") {
		key, value, found := strings.Cut(segment, "=")
		if !found {
			continue
		}
		switch strings.TrimSpace(key) {
		case "t":
			signature.Timestamp = strings.TrimSpace(value)
		case "v1":
			signature.Digest = strings.TrimSpace(value)
		}
	}
	return signature, signature.Timestamp != "" && signature.Digest != ""
}

// VerifyWebhookSignature validates the signed bytes before checking replay age.
func VerifyWebhookSignature(raw []byte, header, secret string, now time.Time, tolerance time.Duration) bool {
	if secret == "" || len(raw) > 2<<20 || tolerance < 0 {
		return false
	}
	signature, ok := ParseSignatureHeader(header)
	if !ok {
		return false
	}
	seconds, err := strconv.ParseFloat(signature.Timestamp, 64)
	if err != nil || math.IsNaN(seconds) || math.IsInf(seconds, 0) {
		return false
	}
	digest := hmac.New(sha256.New, []byte(secret))
	_, _ = digest.Write([]byte(signature.Timestamp + "."))
	_, _ = digest.Write(raw)
	if !constantTimeEqual(hex.EncodeToString(digest.Sum(nil)), signature.Digest) {
		return false
	}
	return math.Abs(float64(now.UnixMilli())/1000-seconds) <= tolerance.Seconds()
}

func VerifyWebhookAuthorization(actual, expected string) bool {
	return actual != "" && expected != "" && len(actual) <= 8192 && constantTimeEqual(expected, actual)
}

func constantTimeEqual(a, b string) bool {
	given, want := sha256.Sum256([]byte(a)), sha256.Sum256([]byte(b))
	return hmac.Equal(given[:], want[:])
}
