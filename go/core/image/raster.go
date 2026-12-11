package image

import "context"

// RawImage contains straight-alpha RGBA bytes in row-major order.
type RawImage struct {
	Width, Height int
	Data          []byte
}

// RasterCodec is the optional image-provider capability used by compositors.
type RasterCodec interface {
	Decode(context.Context, []byte) (RawImage, error)
	Encode(context.Context, RawImage, Format, int) ([]byte, error)
	ResizeRaw(context.Context, RawImage, int, int) (RawImage, error)
}
