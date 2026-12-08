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

// Matrix holds the QR modules and the quiet-zone margin used by both renderers.
type Matrix struct {
	modules [][]bool
	margin  int
}

func (m Matrix) ModuleCount() int { return len(m.modules) }
func (m Matrix) Margin() int      { return m.margin }

func (m Matrix) IsDark(row, column int) bool {
	return row >= 0 && row < len(m.modules) && column >= 0 && column < len(m.modules[row]) && m.modules[row][column]
}

// BuildMatrix encodes text using the smallest QR version that fits.
func BuildMatrix(value string, correction Correction, quietZone *int) (Matrix, error) {
	if value == "" {
		return Matrix{}, errors.New("value must be a non-empty string")
	}
	margin := 2
	if quietZone != nil {
		margin = *quietZone
	}
	if margin < 0 || margin > maxMargin {
		return Matrix{}, fmt.Errorf("margin must be between 0 and %d", maxMargin)
	}
	level, ok := map[Correction]qr.RecoveryLevel{"": qr.Medium, Low: qr.Low, Medium: qr.Medium, Quartile: qr.High, High: qr.Highest}[correction]
	if !ok {
		return Matrix{}, errors.New("errorCorrection must be one of: L, M, Q, H")
	}
	code, err := qr.New(value, level)
	if err != nil {
		return Matrix{}, errors.New("value does not fit the requested QR code")
	}
	code.DisableBorder = true
	return Matrix{modules: code.Bitmap(), margin: margin}, nil
}

// Generate encodes text and renders a bounded bitmap or vector image.
func Generate(value string, options Options) (Result, error) {
	if options.Format != "" && options.Format != SVG && options.Format != PNG && options.Format != DataURL {
		return Result{}, errors.New("format must be one of: svg, png, dataUrl")
	}
	options, err := renderOptions(options)
	if err != nil {
		return Result{}, err
	}
	matrix, err := BuildMatrix(value, options.ErrorCorrection, options.Margin)
	if err != nil {
		return Result{}, err
	}
	if options.Format == PNG {
		data, err := RenderPNG(matrix, options)
		return Result{ContentType: PNGContentType, Data: data}, err
	}
	data, err := RenderSVG(matrix, options)
	if err != nil {
		return Result{}, err
	}
	if options.Format == DataURL {
		return Result{ContentType: "text/plain; charset=utf-8", Data: []byte("data:image/svg+xml;base64," + base64.StdEncoding.EncodeToString(data))}, nil
	}
	return Result{ContentType: SVGContentType, Data: data}, nil
}

func renderOptions(options Options) (Options, error) {
	if options.Size == 0 {
		options.Size = 200
	}
	if options.Size < 1 || options.Size > maxSize {
		return Options{}, fmt.Errorf("size must be between 1 and %d", maxSize)
	}
	if options.Foreground == "" {
		options.Foreground = "#000"
	}
	if options.Background == "" {
		options.Background = "#fff"
	}
	return options, nil
}

var cssColor = regexp.MustCompile(`^(#(?:[[:xdigit:]]{3,4}|[[:xdigit:]]{6}|[[:xdigit:]]{8})|[a-zA-Z]+|(?:rgb|hsl)a?\([0-9.,% +/\-]+\))$`)

func RenderSVG(matrix Matrix, options Options) ([]byte, error) {
	if matrix.ModuleCount() == 0 {
		return nil, errors.New("QR matrix is empty")
	}
	options, err := renderOptions(options)
	if err != nil {
		return nil, err
	}
	if !cssColor.MatchString(options.Foreground) || !cssColor.MatchString(options.Background) {
		return nil, errors.New("SVG colors must be hex, named colors, or RGB/HSL values")
	}
	total := matrix.ModuleCount() + matrix.margin*2
	markup := fmt.Sprintf(`<svg xmlns="http://www.w3.org/2000/svg" width="%d" height="%d" viewBox="0 0 %d %d" shape-rendering="crispEdges"><rect x="0" y="0" width="%d" height="%d" fill="%s"/><path d="%s" fill="%s"/></svg>`,
		options.Size, options.Size, total, total, total, total, options.Background, BuildSVGPath(matrix), options.Foreground)
	return []byte(markup), nil
}

// BuildSVGPath collapses each horizontal run into one rectangular path segment.
func BuildSVGPath(matrix Matrix) string {
	var path strings.Builder
	for y, row := range matrix.modules {
		for x := 0; x < len(row); {
			if !row[x] {
				x++
				continue
			}
			start := x
			for x < len(row) && row[x] {
				x++
			}
			fmt.Fprintf(&path, "M%d %dh%dv1h-%dz", start+matrix.margin, y+matrix.margin, x-start, x-start)
		}
	}
	return path.String()
}

func RenderPNG(matrix Matrix, options Options) ([]byte, error) {
	if matrix.ModuleCount() == 0 {
		return nil, errors.New("QR matrix is empty")
	}
	options, err := renderOptions(options)
	if err != nil {
		return nil, err
	}
	foreground, err := ParseColor(options.Foreground)
	if err != nil {
		return nil, err
	}
	background, err := ParseColor(options.Background)
	if err != nil {
		return nil, err
	}
	total := matrix.ModuleCount() + matrix.margin*2
	module := max(1, options.Size/total)
	size := max(options.Size, total*module)
	origin := (size-total*module)/2 + matrix.margin*module
	picture := image.NewPaletted(image.Rect(0, 0, size, size), color.Palette{background, foreground})
	for y, row := range matrix.modules {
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

func ParseColor(raw string) (color.RGBA, error) {
	failure := errors.New("PNG colors must be three- or six-digit hexadecimal values")
	raw = strings.TrimPrefix(strings.TrimSpace(raw), "#")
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
