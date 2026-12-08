// Package frameimage decodes bounded first-frame video references.
package frameimage

import (
	"bytes"
	"encoding/base64"
	"regexp"
	"strings"

	"github.com/molecule-dev/molecule/go/core/aivideo"
)

const MaxBytes = 32 << 20

var dataPrefix = regexp.MustCompile(`(?i)^data:[^;,]+;base64,`)

// Decode accepts raw bytes or base64. It returns a MIME type and file extension.
func Decode(image aivideo.Media) ([]byte, string, string, error) {
	if image.URL != "" {
		return nil, "", "", aivideo.ErrInput
	}
	data := image.Data
	if image.Base64 != "" {
		if len(data) != 0 {
			return nil, "", "", aivideo.ErrInput
		}
		encoded := dataPrefix.ReplaceAllString(strings.TrimSpace(image.Base64), "")
		if len(encoded) > base64.StdEncoding.EncodedLen(MaxBytes) {
			return nil, "", "", aivideo.ErrInput
		}
		var err error
		if data, err = base64.StdEncoding.DecodeString(encoded); err != nil {
			if data, err = base64.RawStdEncoding.DecodeString(encoded); err != nil {
				return nil, "", "", aivideo.ErrInput
			}
		}
	}
	if len(data) == 0 || len(data) > MaxBytes {
		return nil, "", "", aivideo.ErrInput
	}
	switch {
	case bytes.HasPrefix(data, []byte{0xff, 0xd8, 0xff}):
		return data, "image/jpeg", "jpg", nil
	case len(data) >= 12 && string(data[:4]) == "RIFF" && string(data[8:12]) == "WEBP":
		return data, "image/webp", "webp", nil
	default:
		return data, "image/png", "png", nil
	}
}
