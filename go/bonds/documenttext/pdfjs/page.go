package pdfjs

import (
	"context"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/ledongthuc/pdf"
	"github.com/molecule-dev/molecule/go/core/documenttext"
	"golang.org/x/text/unicode/norm"
)

// PDF.js treats gaps up to 0.102 em as character tracking. TJ operands are
// expressed in thousandths of the current font size with the opposite sign.
const trackingSpace = 102

const maxFormDepth, maxFormsPerPage = 16, 4096

// PDF.js normalizes selected compatibility glyphs after decoding the font map.
// Applying NFKC to the full text would change other glyphs, such as circled digits.
var compatibilityGlyphs = regexp.MustCompile(`[` +
	`\x{00a0}\x{00b5}\x{037e}\x{0eb3}\x{2000}-\x{200a}\x{202f}\x{2126}` +
	`\x{fb00}-\x{fb04}\x{fb06}\x{fb20}-\x{fb36}\x{fb38}-\x{fb3c}\x{fb3e}\x{fb40}\x{fb41}\x{fb43}\x{fb44}` +
	`\x{fb46}-\x{fba1}\x{fba4}-\x{fba9}\x{fbae}-\x{fbb1}\x{fbd3}-\x{fbdc}\x{fbde}-\x{fbe7}\x{fbea}-\x{fbf8}\x{fbfc}\x{fbfd}` +
	`\x{fc00}-\x{fc5d}\x{fc64}-\x{fcf1}\x{fcf5}-\x{fd3d}\x{fd88}\x{fdf4}\x{fdfa}\x{fdfb}\x{fe71}\x{fe77}\x{fe79}\x{fe7b}\x{fe7d}` +
	`]+`)

// pageText keeps explicit line moves inside a text block, using the native
// parser for stream decoding and font character maps.
func pageText(ctx context.Context, page pdf.Page) string {
	content := page.V.Key("Contents")
	if content.Kind() == pdf.Null {
		return ""
	}
	var text strings.Builder
	remainingForms := maxFormsPerPage
	interpretText(ctx, &text, content, page.Resources(), &remainingForms, 0)
	return orderBidirectionalText(text.String())
}

func interpretText(ctx context.Context, text *strings.Builder, content, resources pdf.Value, remainingForms *int, depth int) {
	// PDF.js starts a fresh text run when entering a form. Its first run is
	// appended directly, and explicit line moves within the form still emit EOLs.
	start := text.Len()
	var encoder pdf.TextEncoding
	fonts := make(map[string]pdf.TextEncoding)
	var baseline, leading, spacing float64
	newLine := false
	moveLine := func() {
		baseline -= leading
		newLine = true
		spacing = 0
	}
	show := func(raw string) {
		if encoder != nil {
			raw = encoder.Decode(raw)
		}
		if raw == "" {
			return
		}
		if newLine && text.Len() > start {
			text.WriteByte('\n')
		} else if spacing > trackingSpace && text.Len() > start {
			last, _ := utf8.DecodeLastRuneInString(text.String())
			first, _ := utf8.DecodeRuneInString(raw)
			if !unicode.IsSpace(last) && !unicode.IsSpace(first) {
				text.WriteByte(' ')
			}
		}
		text.WriteString(normalizeText(raw))
		newLine = false
		spacing = 0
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
			spacing = 0
		case "T*":
			moveLine()
		case "TL":
			require(1)
			leading = args.Pop().Float64()
		case "Td", "TD":
			require(2)
			dy := args.Pop().Float64()
			spacing = 0
			if operator == "TD" {
				leading = -dy
			}
			if dy != 0 {
				baseline += dy
				newLine = true
			}
		case "Tm":
			require(6)
			spacing = 0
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
				font := pdf.Font{V: resources.Key("Font").Key(name)}
				encoder = font.Encoder()
				fonts[name] = encoder
			}
		case "Do":
			require(1)
			form := resources.Key("XObject").Key(args.Pop().Name())
			if form.Kind() != pdf.Stream || form.Key("Subtype").Name() != "Form" {
				break
			}
			if depth >= maxFormDepth || *remainingForms == 0 {
				panic(documenttext.ErrPDF)
			}
			*remainingForms -= 1
			local := form.Key("Resources")
			if local.Kind() == pdf.Null {
				local = resources
			}
			before := text.Len()
			interpretText(ctx, text, form, local, remainingForms, depth+1)
			if text.Len() != before {
				newLine = true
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
				item := items.Index(i)
				switch item.Kind() {
				case pdf.String:
					show(item.RawString())
				case pdf.Integer, pdf.Real:
					spacing -= item.Float64()
				}
			}
		}
		for args.Len() != 0 {
			args.Pop()
		}
	})
}

func normalizeText(text string) string {
	// Preserve the long s in this ligature, as PDF.js does.
	text = strings.ReplaceAll(text, "ﬅ", "ſt")
	return compatibilityGlyphs.ReplaceAllStringFunc(text, norm.NFKC.String)
}
