// Package ocrtest renders a synthetic document used by OCR integration tests.
package ocrtest

import (
	"bytes"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"testing"

	"github.com/molecule-dev/molecule/go/core/ocr"
)

const Text = "GO TEST"

var glyphs = map[rune][7]byte{
	'G': {14, 17, 16, 23, 17, 17, 15},
	'O': {14, 17, 17, 17, 17, 17, 14},
	'T': {31, 4, 4, 4, 4, 4, 4},
	'E': {31, 16, 16, 30, 16, 16, 31},
	'S': {15, 16, 16, 14, 1, 1, 30},
}

func Picture(t testing.TB) ocr.Input {
	t.Helper()
	const unit, border = 8, 24
	picture := image.NewGray(image.Rect(0, 0, len(Text)*6*unit+2*border, 7*unit+2*border))
	draw.Draw(picture, picture.Bounds(), image.NewUniform(color.White), image.Point{}, draw.Src)
	for index, symbol := range Text {
		for y, bits := range glyphs[symbol] {
			for x := range 5 {
				if bits&(1<<uint(4-x)) == 0 {
					continue
				}
				startX, startY := border+(index*6+x)*unit, border+y*unit
				draw.Draw(picture, image.Rect(startX, startY, startX+unit, startY+unit), image.NewUniform(color.Black), image.Point{}, draw.Src)
			}
		}
	}
	var data bytes.Buffer
	if err := png.Encode(&data, picture); err != nil {
		t.Fatal("could not encode an in-memory OCR fixture")
	}
	return ocr.Input{Data: data.Bytes(), MIMEType: "image/png"}
}
