package exportpptx

import (
	"bytes"
	"regexp"
)

// ImageFormat identifies an image container the exporter refuses to embed.
type ImageFormat string

const (
	ImageFormatICNS ImageFormat = "icns"
	ImageFormatJXL  ImageFormat = "jxl"
	ImageFormatHEIF ImageFormat = "heif"
)

var blockedLabels = []struct {
	format ImageFormat
	label  *regexp.Regexp
}{
	{ImageFormatICNS, regexp.MustCompile(`(?i)(^|[./])icns\b|image/x-icns`)},
	{ImageFormatJXL, regexp.MustCompile(`(?i)(^|[./])jxl\b|image/jxl`)},
	{ImageFormatHEIF, regexp.MustCompile(`(?i)(^|[./])(heic|heif)\b|image/heic|image/heif`)},
}

// SniffBlockedFormat recognizes unsupported containers using their signatures.
func SniffBlockedFormat(data []byte) ImageFormat {
	if bytes.HasPrefix(data, []byte("icns")) {
		return ImageFormatICNS
	}
	if bytes.HasPrefix(data, []byte{0xff, 0x0a}) {
		return ImageFormatJXL
	}
	if len(data) >= 12 && string(data[4:8]) == "ftyp" {
		switch string(data[8:12]) {
		case "jxl ":
			return ImageFormatJXL
		case "heic", "heix", "heim", "heis", "hevc", "hevx", "mif1", "msf1":
			return ImageFormatHEIF
		}
	}
	return ""
}

// BlockedFormatFromLabel reports unsupported MIME types and extensions.
func BlockedFormatFromLabel(label string) ImageFormat {
	for _, entry := range blockedLabels {
		if entry.label.MatchString(label) {
			return entry.format
		}
	}
	return ""
}

// CheckImageFormat rejects unsupported containers before image decoding.
func CheckImageFormat(data []byte, mime, source string) error {
	if SniffBlockedFormat(data) != "" || BlockedFormatFromLabel(mime) != "" || BlockedFormatFromLabel(source) != "" {
		return ErrImage
	}
	return nil
}

var svgTag = regexp.MustCompile(`<svg[\s>]`)

// SniffImageMIME identifies supported image signatures before full validation.
func SniffImageMIME(data []byte) string {
	switch {
	case bytes.HasPrefix(data, []byte("\x89PNG")):
		return "image/png"
	case bytes.HasPrefix(data, []byte("\xff\xd8\xff")):
		return "image/jpeg"
	case bytes.HasPrefix(data, []byte("GIF87a")), bytes.HasPrefix(data, []byte("GIF89a")):
		return "image/gif"
	case len(data) >= 12 && string(data[:4]) == "RIFF" && string(data[8:12]) == "WEBP":
		return "image/webp"
	case bytes.HasPrefix(data, []byte("BM")):
		return "image/bmp"
	}
	head := bytes.TrimSpace(data[:min(len(data), 256)])
	if bytes.HasPrefix(head, []byte("<")) && svgTag.Match(head) {
		return svgMIME
	}
	return ""
}
