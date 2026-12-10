package pdfjs

import (
	"context"
	"strings"

	"github.com/ledongthuc/pdf"
	"github.com/molecule-dev/molecule/go/core/documenttext"
)

// pageText keeps explicit line moves inside a text block, using the native
// parser for stream decoding and font character maps.
func pageText(ctx context.Context, page pdf.Page) string {
	content := page.V.Key("Contents")
	if content.Kind() == pdf.Null {
		return ""
	}
	var text strings.Builder
	var encoder pdf.TextEncoding
	fonts := make(map[string]pdf.TextEncoding)
	var baseline, leading float64
	newLine := false
	moveLine := func() {
		baseline -= leading
		newLine = true
	}
	show := func(raw string) {
		if encoder != nil {
			raw = encoder.Decode(raw)
		}
		if raw == "" {
			return
		}
		if newLine && text.Len() != 0 {
			text.WriteByte('\n')
		}
		text.WriteString(raw)
		newLine = false
	}
	pdf.Interpret(content, func(args *pdf.Stack, operator string) {
		if err := ctx.Err(); err != nil {
			panic(err)
		}
		require := func(count int) {
			if args.Len() != count {
				panic(documenttext.ErrPDF)
			}
		}
		switch operator {
		case "BT":
			baseline = 0
			newLine = true
		case "T*":
			moveLine()
		case "TL":
			require(1)
			leading = args.Pop().Float64()
		case "Td", "TD":
			require(2)
			dy := args.Pop().Float64()
			if operator == "TD" {
				leading = -dy
			}
			if dy != 0 {
				baseline += dy
				newLine = true
			}
		case "Tm":
			require(6)
			if y := args.Pop().Float64(); y != baseline {
				baseline = y
				newLine = true
			}
		case "Tf":
			require(2)
			args.Pop()
			name := args.Pop().Name()
			var present bool
			encoder, present = fonts[name]
			if !present {
				font := page.Font(name)
				encoder = font.Encoder()
				fonts[name] = encoder
			}
		case "'":
			require(1)
			moveLine()
			show(args.Pop().RawString())
		case `"`:
			require(3)
			moveLine()
			show(args.Pop().RawString())
		case "Tj":
			require(1)
			show(args.Pop().RawString())
		case "TJ":
			require(1)
			items := args.Pop()
			for i := 0; i < items.Len(); i++ {
				if item := items.Index(i); item.Kind() == pdf.String {
					show(item.RawString())
				}
			}
		}
		for args.Len() != 0 {
			args.Pop()
		}
	})
	return text.String()
}
