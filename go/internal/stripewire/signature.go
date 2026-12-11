// Package stripewire implements shared Stripe protocol checks.
package stripewire

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// HeaderValues includes all spellings so callers can reject ambiguous duplicates.
func HeaderValues(headers http.Header, name string) []string {
	var values []string
	for key, entries := range headers {
		if strings.EqualFold(key, name) {
			values = append(values, entries...)
		}
	}
	return values
}

// VerifySignature checks a raw Stripe v1 signature within the allowed time window.
func VerifySignature(payload []byte, header, secret string, now time.Time, tolerance time.Duration) bool {
	if secret == "" || len(payload) == 0 || len(payload) > 2<<20 || header == "" || len(header) > 4096 || tolerance <= 0 {
		return false
	}
	var timestamp string
	var haveTimestamp bool
	var signatures []string
	for item := range strings.SplitSeq(header, ",") {
		key, value, found := strings.Cut(strings.TrimSpace(item), "=")
		if !found {
			continue
		}
		switch key {
		case "t":
			if haveTimestamp {
				return false
			}
			timestamp, haveTimestamp = value, true
		case "v1":
			signatures = append(signatures, value)
		}
	}
	stamp, err := strconv.ParseInt(timestamp, 10, 64)
	if err != nil {
		return false
	}
	age := now.Sub(time.Unix(stamp, 0))
	if age > tolerance || age < -tolerance {
		return false
	}
	signed := hmac.New(sha256.New, []byte(secret))
	signed.Write([]byte(timestamp + "."))
	signed.Write(payload)
	want := signed.Sum(nil)
	valid := false
	for _, signature := range signatures {
		actual, err := hex.DecodeString(signature)
		if err == nil && hmac.Equal(actual, want) {
			valid = true
		}
	}
	return valid
}
