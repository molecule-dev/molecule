package imagewire

import (
	"bytes"
	"encoding/binary"

	bondimage "github.com/molecule-dev/molecule/go/core/image"
)

// Detect recognizes raster formats before invoking a decoder or subprocess.
func Detect(data []byte) bondimage.Format {
	switch {
	case bytes.HasPrefix(data, []byte("\x89PNG\r\n\x1a\n")):
		return bondimage.PNG
	case bytes.HasPrefix(data, []byte("\xff\xd8\xff")):
		return bondimage.JPEG
	case bytes.HasPrefix(data, []byte("GIF87a")), bytes.HasPrefix(data, []byte("GIF89a")):
		return bondimage.GIF
	case bytes.HasPrefix(data, []byte("II*\x00")), bytes.HasPrefix(data, []byte("MM\x00*")),
		bytes.HasPrefix(data, []byte("II+\x00")), bytes.HasPrefix(data, []byte("MM\x00+")):
		return bondimage.TIFF
	case len(data) >= 12 && string(data[:4]) == "RIFF" && string(data[8:12]) == "WEBP":
		return bondimage.WebP
	case len(data) >= 16 && string(data[4:8]) == "ftyp":
		size := int(binary.BigEndian.Uint32(data[:4]))
		if size < 16 || size > len(data) {
			return ""
		}
		if isAVIF(data[8:12]) {
			return bondimage.AVIF
		}
		for i := 16; i+4 <= min(size, 256); i += 4 {
			if isAVIF(data[i : i+4]) {
				return bondimage.AVIF
			}
		}
	}
	return ""
}

func isAVIF(brand []byte) bool { return string(brand) == "avif" || string(brand) == "avis" }

func MIME(format bondimage.Format) string {
	switch format {
	case bondimage.JPEG, bondimage.PNG, bondimage.GIF, bondimage.TIFF, bondimage.WebP, bondimage.AVIF:
		return "image/" + string(format)
	}
	return ""
}
