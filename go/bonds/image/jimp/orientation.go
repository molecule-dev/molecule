package jimp

import (
	"bytes"
	"context"
	"encoding/binary"
	"image"
)

// jpegOrientation reads the EXIF orientation from JPEG metadata before the
// first scan. An invalid or missing tag leaves the decoded pixels unchanged.
func jpegOrientation(file []byte) uint16 {
	if len(file) < 2 || file[0] != 0xff || file[1] != 0xd8 {
		return 1
	}
	for offset := 2; offset < len(file) && file[offset] == 0xff; {
		for offset < len(file) && file[offset] == 0xff {
			offset++
		}
		if offset == len(file) {
			break
		}
		marker := file[offset]
		offset++
		if marker == 0xda || marker == 0xd9 || len(file)-offset < 2 {
			break
		}
		length := int(binary.BigEndian.Uint16(file[offset:]))
		if length < 2 || length > len(file)-offset {
			break
		}
		if marker == 0xe1 {
			segment := file[offset+2 : offset+length]
			if bytes.HasPrefix(segment, []byte("Exif\x00\x00")) {
				if value := readOrientation(segment[6:]); value >= 1 && value <= 8 {
					return value
				}
			}
		}
		offset += length
	}
	return 1
}

func readOrientation(tiff []byte) uint16 {
	if len(tiff) < 8 {
		return 0
	}
	var order binary.ByteOrder
	switch string(tiff[:2]) {
	case "II":
		order = binary.LittleEndian
	case "MM":
		order = binary.BigEndian
	default:
		return 0
	}
	offset := order.Uint32(tiff[4:])
	if order.Uint16(tiff[2:]) != 42 || offset < 8 || offset > uint32(len(tiff)-2) {
		return 0
	}
	count := int(order.Uint16(tiff[offset:]))
	entries := tiff[offset+2:]
	if count > len(entries)/12 {
		return 0
	}
	for i := range count {
		entry := entries[i*12:]
		if order.Uint16(entry) == 0x112 && order.Uint16(entry[2:]) == 3 && order.Uint32(entry[4:]) == 1 {
			return order.Uint16(entry[8:])
		}
	}
	return 0
}

func orient(ctx context.Context, source image.Image, orientation uint16) (image.Image, error) {
	if orientation <= 1 || orientation > 8 {
		return source, ctx.Err()
	}
	bounds := source.Bounds()
	width, height := bounds.Dx(), bounds.Dy()
	destWidth, destHeight := width, height
	if orientation >= 5 {
		destWidth, destHeight = height, width
	}
	result := image.NewNRGBA(image.Rect(0, 0, destWidth, destHeight))
	for y := range destHeight {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		for x := range destWidth {
			sx, sy := x, y
			switch orientation {
			case 2:
				sx = width - 1 - x
			case 3:
				sx, sy = width-1-x, height-1-y
			case 4:
				sy = height - 1 - y
			case 5:
				sx, sy = y, x
			case 6:
				sx, sy = y, height-1-x
			case 7:
				sx, sy = width-1-y, height-1-x
			case 8:
				sx, sy = width-1-y, x
			}
			result.Set(x, y, source.At(bounds.Min.X+sx, bounds.Min.Y+sy))
		}
	}
	return result, nil
}
