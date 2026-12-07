// Package qrcode renders QR codes as PNG, SVG, or an SVG data URL.
package qrcode

import (
	"bytes"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"regexp"
	"strings"

	qr "github.com/skip2/go-qrcode"
)

type Format string

type Correction string

const (
	SVG            Format     = "svg"
	PNG            Format     = "png"
	DataURL        Format     = "dataUrl"
	Low            Correction = "L"
	Medium         Correction = "M"
	Quartile       Correction = "Q"
	High           Correction = "H"
	SVGContentType            = "image/svg+xml"
	PNGContentType            = "image/png"
	maxSize                   = 4096
	maxMargin                 = 64
)

// Options controls the rendered code. A nil margin uses a two-module quiet zone.
type Options struct {
	Format          Format
	Size            int
	ErrorCorrection Correction
	Margin          *int
	Foreground      string
	Background      string
}

// Result holds encoded data and the corresponding HTTP media type.
type Result struct {
	ContentType string
	Data        []byte
}

// Generate encodes text and renders a bounded bitmap or vector image.
func Generate(value string, options Options) (Result, error) {
	if value == "" {
		return Result{}, errors.New("value must be a non-empty string")
	}
	if options.Size == 0 {
		options.Size = 200
	}
	if options.Size < 1 || options.Size > maxSize {
		return Result{}, fmt.Errorf("size must be between 1 and %d", maxSize)
	}
	if options.Foreground == "" {
		options.Foreground = "#000"
	}
	if options.Background == "" {
		options.Background = "#fff"
	}
	margin := 2
	if options.Margin != nil {
		margin = *options.Margin
	}
	if margin < 0 || margin > maxMargin {
		return Result{}, fmt.Errorf("margin must be between 0 and %d", maxMargin)
	}
	level, ok := map[Correction]qr.RecoveryLevel{"": qr.Medium, Low: qr.Low, Medium: qr.Medium, Quartile: qr.High, High: qr.Highest}[options.ErrorCorrection]
	if !ok {
		return Result{}, errors.New("errorCorrection must be one of: L, M, Q, H")
	}
	if options.Format != "" && options.Format != SVG && options.Format != PNG && options.Format != DataURL {
		return Result{}, errors.New("format must be one of: svg, png, dataUrl")
	}
	code, err := qr.New(value, level)
	if err != nil {
		return Result{}, errors.New("value does not fit the requested QR code")
	}
	code.DisableBorder = true
	matrix := code.Bitmap()
	if options.Format == PNG {
		data, err := renderPNG(matrix, margin, options)
		return Result{ContentType: PNGContentType, Data: data}, err
	}
	data, err := renderSVG(matrix, margin, options)
	if err != nil {
		return Result{}, err
	}
	if options.Format == DataURL {
		return Result{ContentType: "text/plain; charset=utf-8", Data: []byte("data:image/svg+xml;base64," + base64.StdEncoding.EncodeToString(data))}, nil
	}
	return Result{ContentType: SVGContentType, Data: data}, nil
}

var cssColor = regexp.MustCompile(`^(#(?:[[:xdigit:]]{3,4}|[[:xdigit:]]{6}|[[:xdigit:]]{8})|[a-zA-Z]+|(?:rgb|hsl)a?\([0-9.,% +/\-]+\))$`)

func renderSVG(matrix [][]bool, margin int, options Options) ([]byte, error) {
	if !cssColor.MatchString(options.Foreground) || !cssColor.MatchString(options.Background) {
		return nil, errors.New("SVG colors must be hex, named colors, or RGB/HSL values")
	}
	var svg strings.Builder
	total := len(matrix) + margin*2
	fmt.Fprintf(&svg, `<svg xmlns="http://www.w3.org/2000/svg" width="%d" height="%d" viewBox="0 0 %d %d" shape-rendering="crispEdges"><rect x="0" y="0" width="%d" height="%d" fill="%s"/><path d="`,
		options.Size, options.Size, total, total, total, total, options.Background)
	for y, row := range matrix {
		for x := 0; x < len(row); {
			if !row[x] {
				x++
				continue
			}
			start := x
			for x < len(row) && row[x] {
				x++
			}
			fmt.Fprintf(&svg, "M%d %dh%dv1h-%dz", start+margin, y+margin, x-start, x-start)
		}
	}
	fmt.Fprintf(&svg, `" fill="%s"/></svg>`, options.Foreground)
	return []byte(svg.String()), nil
}

func renderPNG(matrix [][]bool, margin int, options Options) ([]byte, error) {
	foreground, err := parseHex(options.Foreground)
	if err != nil {
		return nil, err
	}
	background, err := parseHex(options.Background)
	if err != nil {
		return nil, err
	}
	total := len(matrix) + margin*2
	module := max(1, options.Size/total)
	size := max(options.Size, total*module)
	origin := (size-total*module)/2 + margin*module
	picture := image.NewPaletted(image.Rect(0, 0, size, size), color.Palette{background, foreground})
	for y, row := range matrix {
		for x, dark := range row {
			if !dark {
				continue
			}
			for py := origin + y*module; py < origin+(y+1)*module; py++ {
				for px := origin + x*module; px < origin+(x+1)*module; px++ {
					picture.SetColorIndex(px, py, 1)
				}
			}
		}
	}
	var output bytes.Buffer
	err = png.Encode(&output, picture)
	return output.Bytes(), err
}

func parseHex(raw string) (color.RGBA, error) {
	failure := errors.New("PNG colors must be three- or six-digit hexadecimal values")
	if !strings.HasPrefix(raw, "#") {
		return color.RGBA{}, failure
	}
	raw = strings.TrimPrefix(raw, "#")
	if len(raw) == 3 {
		raw = string([]byte{raw[0], raw[0], raw[1], raw[1], raw[2], raw[2]})
	}
	if len(raw) != 6 {
		return color.RGBA{}, failure
	}
	channels, err := hex.DecodeString(raw)
	if err != nil {
		return color.RGBA{}, failure
	}
	return color.RGBA{R: channels[0], G: channels[1], B: channels[2], A: 255}, nil
}
