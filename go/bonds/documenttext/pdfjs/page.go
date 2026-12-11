package pdfjs

import (
	"context"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/ledongthuc/pdf"
	"github.com/molecule-dev/molecule/go/core/documenttext"
	pdffont "github.com/pdfcpu/pdfcpu/pkg/font"
	"golang.org/x/text/unicode/norm"
)

// PDF.js treats gaps up to 0.102 em as character tracking. TJ operands are
// expressed in thousandths of the current font size with the opposite sign.
const trackingSpace = 102

const maxFormDepth, maxFormsPerPage = 16, 4096
const maxSavedGraphicsStates = 4096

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
	interpretText(ctx, &text, content, page.Resources(), &remainingForms, 0, textState{scale: 1})
	return orderBidirectionalText(text.String())
}

type textState struct {
	font                          *pdf.Font
	leading, size, characterSpace float64
	wordSpace, scale              float64
}

func interpretText(ctx context.Context, text *strings.Builder, content, resources pdf.Value, remainingForms *int, depth int, state textState) {
	// PDF.js starts a fresh text run when entering a form. Its first run is
	// appended directly, and explicit line moves within the form still emit EOLs.
	start := text.Len()
	var saved []textState
	fonts := make(map[string]*pdf.Font)
	var baseline, spacing, cursor, lineX float64
	horizontal, knownPosition := true, true
	newLine := false
	moveLine := func() {
		baseline -= state.leading
		cursor, knownPosition = lineX, horizontal
		newLine = true
		spacing = 0
	}
	movePosition := func(x, y float64, horizontalMatrix bool) {
		spacing = 0
		if y != baseline {
			newLine = true
		} else if !newLine && knownPosition && horizontalMatrix && state.size > 0 && state.scale > 0 {
			spacing = (x - cursor) * 1000 / (state.size * state.scale)
		}
		cursor, lineX, baseline = x, x, y
		horizontal, knownPosition = horizontalMatrix, horizontalMatrix
	}
	show := func(raw string) {
		if font := state.font; font != nil {
			if knownPosition {
				advance, measured := textAdvance(ctx, font, raw, state.size, state.characterSpace, state.wordSpace)
				cursor += advance * state.scale
				knownPosition = measured
			}
			if encoder := font.Encoder(); encoder != nil {
				raw = encoder.Decode(raw)
			}
		} else {
			knownPosition = false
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
		case "q":
			if len(saved) >= maxSavedGraphicsStates {
				panic(documenttext.ErrPDF)
			}
			saved = append(saved, state)
		case "Q":
			if len(saved) > 0 {
				state = saved[len(saved)-1]
				saved = saved[:len(saved)-1]
			}
		case "BT":
			baseline = 0
			cursor, lineX = 0, 0
			horizontal, knownPosition = true, true
			newLine = true
			spacing = 0
		case "T*":
			moveLine()
		case "TL":
			require(1)
			state.leading = args.Pop().Float64()
		case "Tc":
			require(1)
			state.characterSpace = args.Pop().Float64()
		case "Tw":
			require(1)
			state.wordSpace = args.Pop().Float64()
		case "Tz":
			require(1)
			state.scale = args.Pop().Float64() / 100
		case "Td", "TD":
			require(2)
			dy, dx := args.Pop().Float64(), args.Pop().Float64()
			if operator == "TD" {
				state.leading = -dy
			}
			movePosition(lineX+dx, baseline+dy, horizontal)
		case "Tm":
			require(6)
			y, x := args.Pop().Float64(), args.Pop().Float64()
			d, c, b, a := args.Pop().Float64(), args.Pop().Float64(), args.Pop().Float64(), args.Pop().Float64()
			movePosition(x, y, a == 1 && b == 0 && c == 0 && d == 1)
		case "Tf":
			require(2)
			state.size = args.Pop().Float64()
			name := args.Pop().Name()
			state.font = fonts[name]
			if state.font == nil {
				state.font = &pdf.Font{V: resources.Key("Font").Key(name)}
				fonts[name] = state.font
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
			interpretText(ctx, text, form, local, remainingForms, depth+1, state)
			if text.Len() != before {
				newLine = true
			}
		case "'":
			require(1)
			moveLine()
			show(args.Pop().RawString())
		case `"`:
			require(3)
			raw := args.Pop().RawString()
			state.characterSpace, state.wordSpace = args.Pop().Float64(), args.Pop().Float64()
			moveLine()
			show(raw)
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
					adjustment := item.Float64()
					spacing -= adjustment
					cursor -= adjustment * state.size * state.scale / 1000
				}
			}
		}
		for args.Len() != 0 {
			args.Pop()
		}
	})
}

func textAdvance(ctx context.Context, font *pdf.Font, raw string, size, characterSpace, wordSpace float64) (float64, bool) {
	if size <= 0 || font.V.Key("Subtype").Name() == "Type0" {
		return 0, false
	}
	name := font.BaseFont()
	standardMetrics := pdffont.IsCoreFont(name) && font.V.Key("Encoding").Kind() != pdf.Dict
	var advance float64
	for _, code := range []byte(raw) {
		width := font.Width(int(code))
		if width == 0 && standardMetrics && code >= ' ' && code <= '~' {
			units, err := pdffont.CharWidth(ctx, name, rune(code))
			if err != nil {
				return 0, false
			}
			width = float64(units)
		}
		if width <= 0 {
			return 0, false
		}
		advance += width*size/1000 + characterSpace
		if code == ' ' {
			advance += wordSpace
		}
	}
	return advance, true
}

func normalizeText(text string) string {
	// Preserve the long s in this ligature, as PDF.js does.
	text = strings.ReplaceAll(text, "ﬅ", "ſt")
	return compatibilityGlyphs.ReplaceAllStringFunc(text, norm.NFKC.String)
}
