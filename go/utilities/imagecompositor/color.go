package imagecompositor

import (
	"encoding/hex"
	"image/color"
	"math"
	"regexp"
	"strconv"
	"strings"
	"unicode"
)

var cssDecimalPrefix = regexp.MustCompile(`^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?`)

func cssSpace(ch rune) bool { return ch == '\uFEFF' || ch != '\u0085' && unicode.IsSpace(ch) }

func ParseCSSColor(input string) (color.NRGBA, bool) {
	value := strings.ToLower(strings.TrimFunc(input, cssSpace))
	switch value {
	case "transparent":
		return color.NRGBA{}, true
	case "black":
		return color.NRGBA{A: 255}, true
	case "white":
		return color.NRGBA{R: 255, G: 255, B: 255, A: 255}, true
	}
	if body, ok := strings.CutPrefix(value, "#"); ok {
		if len(body) == 3 || len(body) == 4 {
			var expanded strings.Builder
			for _, digit := range body {
				expanded.WriteRune(digit)
				expanded.WriteRune(digit)
			}
			body = expanded.String()
		}
		var channels = [4]byte{0, 0, 0, 255}
		if len(body) == 6 || len(body) == 8 {
			if _, err := hex.Decode(channels[:], []byte(body)); err == nil {
				return readPixel(channels[:]), true
			}
		}
		return color.NRGBA{}, false
	}
	name, body, ok := strings.Cut(value, "(")
	if !ok || name != "rgb" && name != "rgba" || !strings.HasSuffix(body, ")") {
		return color.NRGBA{}, false
	}
	body = body[:len(body)-1]
	if strings.ContainsRune(body, ')') {
		return color.NRGBA{}, false
	}
	fields := strings.FieldsFunc(body, func(ch rune) bool {
		return cssSpace(ch) || ch == ',' || ch == '/'
	})
	if len(fields) != 3 && len(fields) != 4 {
		return color.NRGBA{}, false
	}
	channels := [4]byte{0, 0, 0, 255}
	for index, field := range fields {
		scalar, percent := strings.CutSuffix(field, "%")
		number, err := strconv.ParseFloat(cssDecimalPrefix.FindString(scalar), 64)
		if err != nil || !finite(number) {
			return color.NRGBA{}, false
		}
		if percent {
			number = number / 100 * 255
		} else if index == 3 {
			number *= 255
		}
		channels[index] = roundByte(number)
	}
	return readPixel(channels[:]), true
}

func cssColor(input string) color.NRGBA {
	pixel, _ := ParseCSSColor(input)
	return pixel
}

// Clamp limits a scalar to the supplied inclusive lower and upper bounds.
func Clamp(value, lower, upper float64) float64 {
	if value < lower {
		return lower
	}
	if value > upper {
		return upper
	}
	return value
}

func LerpRGBA(a, b color.NRGBA, t float64) color.NRGBA {
	fraction := bounded(t, 1)
	interpolate := func(x, y byte) byte { return roundByte(float64(x) + (float64(y)-float64(x))*fraction) }
	return color.NRGBA{R: interpolate(a.R, b.R), G: interpolate(a.G, b.G), B: interpolate(a.B, b.B), A: interpolate(a.A, b.A)}
}

func BlendChannel(mode BlendMode, source, dest byte) byte {
	s, d := float64(source), float64(dest)
	switch mode {
	case Multiply:
		return roundByte(s * d / 255)
	case Screen:
		return roundByte(255 - (255-s)*(255-d)/255)
	case Overlay:
		if dest < 128 {
			return roundByte(2 * s * d / 255)
		}
		return roundByte(255 - 2*(255-s)*(255-d)/255)
	default:
		return source
	}
}

func ComposePixel(mode BlendMode, opacity float64, dest, source color.NRGBA) color.NRGBA {
	pixel := [4]byte{dest.R, dest.G, dest.B, dest.A}
	composePixel(mode, opacity, pixel[:], source)
	return readPixel(pixel[:])
}

func composePixel(mode BlendMode, opacity float64, dest []byte, source color.NRGBA) {
	sa := (float64(source.A) / 255) * bounded(opacity, 1)
	if sa == 0 {
		return
	}
	da := float64(dest[3]) / 255 * (1 - sa)
	alpha := sa + da
	for i, s := range [3]byte{source.R, source.G, source.B} {
		blend := float64(BlendChannel(mode, s, dest[i]))
		dest[i] = roundByte((blend*sa + float64(dest[i])*da) / alpha)
	}
	dest[3] = roundByte(alpha * 255)
}

func finite(values ...float64) bool {
	for _, value := range values {
		if math.IsNaN(value) || math.IsInf(value, 0) {
			return false
		}
	}
	return true
}

func bounded(value, high float64) float64 {
	if math.IsNaN(value) {
		return 0
	}
	return Clamp(value, 0, high)
}

func roundByte(value float64) byte { return byte(math.Floor(bounded(value, 255) + 0.5)) }
