// Package marketwire normalizes common market prices and timestamps.
package marketwire

import (
	"strings"
	"time"
)

// Timestamp parses a market snapshot timestamp, falling back to the current clock.
func Timestamp(clock func() time.Time, candidates ...string) time.Time {
	for _, candidate := range candidates {
		if parsed, err := time.Parse(time.RFC3339Nano, candidate); err == nil {
			return parsed.UTC()
		}
	}
	return clock().UTC()
}

// Currency applies the shared crypto quote currency convention.
func Currency(code string) string {
	if code == "" {
		return "usd"
	}
	return strings.ToLower(code)
}
