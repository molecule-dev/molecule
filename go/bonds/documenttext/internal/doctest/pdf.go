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

func paged(count int, content func(int) string) documenttext.Input {
	font := 3 + 2*count
	objects := []string{"<< /Type /Catalog /Pages 2 0 R >>", ""}
	children := make([]string, 0, count)
	for number := 1; number <= count; number++ {
		children = append(children, fmt.Sprintf("%d 0 R", 1+2*number))
		stream := content(number)
		objects = append(objects, fmt.Sprintf("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Resources << /Font << /F1 %d 0 R >> >> /Contents %d 0 R >>",
			font, 2+2*number), fmt.Sprintf("<< /Length %d >>\nstream\n%s\nendstream", len(stream), stream))
	}
	objects[1] = fmt.Sprintf("<< /Type /Pages /Kids [%s] /Count %d >>", strings.Join(children, " "), count)
	objects = append(objects, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
		"<< /Title (go-document) /Author (Go fixture) /Subject (Contract) >>")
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
