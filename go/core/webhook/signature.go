// Package webhook defines signed event delivery.
package webhook

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
)

// Sign returns the lowercase hexadecimal HMAC-SHA256 of the delivered bytes.
func Sign(payload, secret []byte) string {
	digest := hmac.New(sha256.New, secret)
	_, _ = digest.Write(payload)
	return hex.EncodeToString(digest.Sum(nil))
}

// Verify authenticates the delivered raw bytes using a constant-time comparison.
func Verify(payload, secret []byte, signature string) bool {
	if len(secret) == 0 || len(signature) != sha256.Size*2 {
		return false
	}
	candidate, err := hex.DecodeString(signature)
	if err != nil {
		return false
	}
	digest := hmac.New(sha256.New, secret)
	_, _ = digest.Write(payload)
	return hmac.Equal(digest.Sum(nil), candidate)
}
