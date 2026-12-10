package canvasrender

import (
	"bytes"
	"fmt"
	"regexp"
	"strconv"
	"strings"
)

// portablePDF preserves the published single-page delivery format, including
// the embedded SVG scene. A configured PDF bond can render the full scene.
func portablePDF(doc Document, svg []byte, width, height float64) []byte {
	widthText, heightText := pdfNumber(width), pdfNumber(height)
	var content strings.Builder
	if doc.Background != "" {
		red, green, blue := pdfColor(doc.Background)
		fmt.Fprintf(&content, "%s %s %s rg\n0 0 %s %s re f\n", red, green, blue, widthText, heightText)
	}
	fmt.Fprintf(&content, "BT\n/F1 12 Tf\n1 0 0 1 12 %s Tm\n(canvas \\(%d layers\\)) Tj\nET",
		pdfNumber(height-24), len(doc.Layers))
	var result bytes.Buffer
	result.WriteString("%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
	var offsets []int
	object := func(value string) {
		offsets = append(offsets, result.Len())
		fmt.Fprintf(&result, "%d 0 obj\n%s\nendobj\n", len(offsets), value)
	}
	object("<< /Type /Catalog /Pages 2 0 R >>")
	object("<< /Type /Pages /Kids [3 0 R] /Count 1 >>")
	object(fmt.Sprintf("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 %s %s] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>", widthText, heightText))
	object(fmt.Sprintf("<< /Length %d >>\nstream\n%s\nendstream", content.Len(), content.String()))
	object("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
	object(fmt.Sprintf("<< /Type /EmbeddedFile /Subtype /image#2Bsvg+xml /Length %d >>\nstream\n%s\nendstream", len(svg), svg))
	xref := result.Len()
	fmt.Fprintf(&result, "xref\n0 %d\n0000000000 65535 f \n", len(offsets)+1)
	for _, offset := range offsets {
		fmt.Fprintf(&result, "%010d 00000 n \n", offset)
	}
	fmt.Fprintf(&result, "trailer\n<< /Size %d /Root 1 0 R /Info 2 0 R >>\nstartxref\n%d\n%%%%EOF\n", len(offsets)+1, xref)
	return result.Bytes()
}

var pdfRGB = regexp.MustCompile(`^rgba?\(\s*([0-9]+)\s*,\s*([0-9]+)\s*,\s*([0-9]+)`)

func pdfColor(value string) (string, string, string) {
	if hex, found := strings.CutPrefix(value, "#"); found {
		if len(hex) == 3 {
			hex = string([]byte{hex[0], hex[0], hex[1], hex[1], hex[2], hex[2]})
		}
		if len(hex) == 6 {
			if color, err := strconv.ParseUint(hex, 16, 24); err == nil {
				return pdfNumber(float64(color>>16) / 255), pdfNumber(float64(color>>8&255) / 255), pdfNumber(float64(color&255) / 255)
			}
		}
	}
	if rgb := pdfRGB.FindStringSubmatch(value); len(rgb) == 4 {
		red, _ := strconv.ParseFloat(rgb[1], 64)
		green, _ := strconv.ParseFloat(rgb[2], 64)
		blue, _ := strconv.ParseFloat(rgb[3], 64)
		if bounded(red, 0, 255) && bounded(green, 0, 255) && bounded(blue, 0, 255) {
			return pdfNumber(red / 255), pdfNumber(green / 255), pdfNumber(blue / 255)
		}
	}
	return "1", "1", "1"
}

func pdfNumber(value float64) string {
	return strings.TrimRight(strings.TrimRight(strconv.FormatFloat(value, 'f', 4, 64), "0"), ".")
}
