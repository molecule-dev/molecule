// Package uuid generates and formats resource identifiers.
package uuid

import (
	"crypto/rand"
	"encoding/hex"
)

// New returns a version 4 UUID.
func New() string {
	bytes := [16]byte{}
	rand.Read(bytes[:])
	bytes[6] = (bytes[6] & 15) | 64
	bytes[8] = (bytes[8] & 63) | 128
	return Format(bytes)
}

// Format formats a native UUID in its wire representation.
func Format(bytes [16]byte) string {
	text := hex.EncodeToString(bytes[:])
	return text[:8] + "-" + text[8:12] + "-" + text[12:16] + "-" + text[16:20] + "-" + text[20:]
}
