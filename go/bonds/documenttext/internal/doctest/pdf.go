// Package doctest makes synthetic fixtures for PDF provider tests.
package doctest

import (
	"fmt"
	"strings"

	"github.com/molecule-dev/molecule/go/core/documenttext"
)

func Paged(count int) documenttext.Input {
	return paged(count, func(number int) string { return fmt.Sprintf("BT /F1 12 Tf 10 40 Td (Go page %d) Tj ET", number) })
}

func TextOperators(stream string) documenttext.Input {
	return paged(1, func(_ int) string { return stream })
}

func CroppedText() documenttext.Input {
	return fixture([]string{
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 200 100] /CropBox [0 0 130 90] >>",
		"<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
		streamObject("", `BT /F1 12 Tf 10 99 Td (outside above) Tj ET
BT /F1 12 Tf 110 75 Td (Visible) Tj ET
q 1 0 0 1 -80 0 cm BT /F1 12 Tf 100 50 Td (after transform) Tj ET Q
BT /F1 12 Tf 20 25 Td (after restore) Tj ET`),
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
		"<< /Title (go-document) /Author (Go fixture) /Subject (Contract) >>",
	})
}

// CompatibilityText supplies explicit Unicode glyphs independently of the host fonts.
func CompatibilityText() documenttext.Input {
	return mappedText("BT /F1 12 Tf 10 40 Td (ABCDEFGH) Tj ET", `8 beginbfchar
<41> <004F>
<42> <FB03>
<43> <00A0>
<44> <00B5>
<45> <2126>
<46> <FB05>
<47> <2460>
<48> <00E9>
endbfchar`)
}

// BidirectionalText supplies a pure Hebrew line and another with Latin text and numerals.
func BidirectionalText() documenttext.Input {
	return mappedText("BT /F1 12 Tf 10 85 Td [(A) -5 (B) -5 (C)] TJ 0 -24 Td (DEFGDEF ABC 123) Tj ET", `11 beginbfchar
<20> <0020>
<31> <0031>
<32> <0032>
<33> <0033>
<41> <05D2>
<42> <05D1>
<43> <05D0>
<44> <0047>
<45> <006F>
<46> <006C>
<47> <0061>
endbfchar`)
}

func GraphicsStateText() documenttext.Input {
	return mappedText(`BT /F2 12 Tf 10 90 Td (Go first) Tj ET
q BT /F1 12 Tf 10 70 Td (AB) Tj ET Q
BT 10 50 Td (AB restored) Tj ET`, `2 beginbfchar
<41> <0047>
<42> <006F>
endbfchar`)
}

func mappedText(content, mappings string) documenttext.Input {
	return fixture([]string{
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Resources << /Font << /F1 5 0 R /F2 7 0 R >> >> /Contents 4 0 R >>",
		streamObject("", content),
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /ToUnicode 6 0 R >>",
		streamObject("", `/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def
/CMapName /GoFixture def
/CMapType 2 def
1 begincodespacerange
<00> <FF>
endcodespacerange
`+mappings+`
endcmap
CMapName currentdict /CMap defineresource pop
end
end`),
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
		"<< /Title (go-document) /Author (Go fixture) /Subject (Contract) >>",
	})
}

// FormText draws text in the page and in independently positioned nested forms.
func FormText() documenttext.Input {
	return fixture([]string{
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Resources << /Font << /F1 7 0 R >> /XObject << /Outer 5 0 R >> >> /Contents 4 0 R >>",
		streamObject("", "BT /F1 12 Tf 10 90 Td (Go page text) Tj ET /Outer Do BT /F1 12 Tf 10 20 Td (Go final text) Tj ET"),
		streamObject("/Type /XObject /Subtype /Form /BBox [0 0 200 100] /Resources << /Font << /F2 7 0 R >> /XObject << /Inner 6 0 R >> >>",
			"BT /F2 12 Tf 10 65 Td (Go outer form) Tj ET /Inner Do"),
		streamObject("/Type /XObject /Subtype /Form /BBox [0 0 200 100] /Resources << /Font << /F3 7 0 R >> >>",
			"BT /F3 12 Tf 10 40 Td (Go nested form) Tj 0 -13 Td (Go nested continuation) Tj ET"),
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
		"<< /Title (go-document) /Author (Go fixture) /Subject (Contract) >>",
	})
}

func InheritedFormFont() documenttext.Input {
	return fixture([]string{
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Resources << /Font << /F1 6 0 R >> /XObject << /Inherited 5 0 R >> >> /Contents 4 0 R >>",
		streamObject("", "BT /F1 12 Tf 10 90 Td (Go first) Tj ET /Inherited Do"),
		streamObject("/Type /XObject /Subtype /Form /BBox [0 0 200 100]", `BT 10 70 Td (Go caf\351) Tj ET`),
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
		"<< /Title (go-document) >>",
	})
}

func paged(count int, content func(int) string) documenttext.Input {
	font := 3 + 2*count
	objects := []string{"<< /Type /Catalog /Pages 2 0 R >>", ""}
	children := make([]string, 0, count)
	for number := 1; number <= count; number++ {
		children = append(children, fmt.Sprintf("%d 0 R", 1+2*number))
		stream := content(number)
		objects = append(objects, fmt.Sprintf("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Resources << /Font << /F1 %d 0 R >> >> /Contents %d 0 R >>",
			font, 2+2*number), streamObject("", stream))
	}
	objects[1] = fmt.Sprintf("<< /Type /Pages /Kids [%s] /Count %d >>", strings.Join(children, " "), count)
	objects = append(objects, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
		"<< /Title (go-document) /Author (Go fixture) /Subject (Contract) >>")
	return fixture(objects)
}

func streamObject(attributes, content string) string {
	return fmt.Sprintf("<< /Length %d %s >>\nstream\n%s\nendstream", len(content), attributes, content)
}

func fixture(objects []string) documenttext.Input {
	var data strings.Builder
	data.WriteString("%PDF-1.4\n")
	offsets := make([]int, len(objects))
	for i, entry := range objects {
		offsets[i] = data.Len()
		fmt.Fprintf(&data, "%d 0 obj\n%s\nendobj\n", i+1, entry)
	}
	xref := data.Len()
	fmt.Fprintf(&data, "xref\n0 %d\n0000000000 65535 f \n", len(objects)+1)
	for _, start := range offsets {
		fmt.Fprintf(&data, "%010d 00000 n \n", start)
	}
	fmt.Fprintf(&data, "trailer\n<< /Size %d /Root 1 0 R /Info %d 0 R >>\nstartxref\n%d\n%%%%EOF\n", len(objects)+1, len(objects), xref)
	return documenttext.Input{Data: []byte(data.String())}
}
