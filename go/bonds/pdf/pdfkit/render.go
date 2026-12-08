// Package pdfkit provides in-process PDF generation and manipulation in Go.
package pdfkit

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	stdhtml "html"
	"math"
	"regexp"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/go-pdf/fpdf"
	"github.com/molecule-dev/molecule/go/core/pdf"
	"golang.org/x/net/html"
)

const maxHTMLBytes = 2 << 20

var errPageLimit = errors.New("pdfkit: document exceeds the page limit")

type Config struct {
	DefaultFont            string
	DefaultFontSize        float64
	LineHeight             float64
	TemplateOpenDelimiter  string
	TemplateCloseDelimiter string
}

type Provider struct {
	config       Config
	placeholders *regexp.Regexp
}

var (
	_ pdf.Provider         = (*Provider)(nil)
	_ pdf.MetadataProvider = (*Provider)(nil)
)

func New(config Config) (*Provider, error) {
	if config.DefaultFont == "" {
		config.DefaultFont = "Helvetica"
	}
	switch strings.ToLower(config.DefaultFont) {
	case "helvetica", "arial", "times", "courier":
	default:
		return nil, errors.New("pdfkit: choose Helvetica, Arial, Times, or Courier")
	}
	if config.DefaultFontSize == 0 {
		config.DefaultFontSize = 12
	}
	if config.LineHeight == 0 {
		config.LineHeight = 1.2
	}
	if config.TemplateOpenDelimiter == "" {
		config.TemplateOpenDelimiter = "{{"
	}
	if config.TemplateCloseDelimiter == "" {
		config.TemplateCloseDelimiter = "}}"
	}
	if !inRange(config.DefaultFontSize, 1, 72) || !inRange(config.LineHeight, 1, 3) ||
		len(config.TemplateOpenDelimiter) > 32 || len(config.TemplateCloseDelimiter) > 32 {
		return nil, errors.New("pdfkit: invalid font, line height, or template delimiters")
	}
	pattern := regexp.QuoteMeta(config.TemplateOpenDelimiter) + `\s*(\w+(?:\.\w+)*)\s*` + regexp.QuoteMeta(config.TemplateCloseDelimiter)
	return &Provider{config, regexp.MustCompile(pattern)}, nil
}

func (*Provider) Name() string { return "pdfkit" }

func (p *Provider) FromTemplate(ctx context.Context, template string, values map[string]any, options *pdf.Options) ([]byte, error) {
	if len(template) > maxHTMLBytes {
		return nil, errors.New("pdfkit: template exceeds the size limit")
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	var content strings.Builder
	end := 0
	for _, match := range p.placeholders.FindAllStringSubmatchIndex(template, -1) {
		key := template[match[2]:match[3]]
		var value any = values
		for part := range strings.SplitSeq(key, ".") {
			fields, _ := value.(map[string]any)
			value = fields[part]
		}
		var replacement string
		if value != nil {
			replacement = stdhtml.EscapeString(fmt.Sprint(value))
		}
		if content.Len()+match[0]-end+len(replacement) > maxHTMLBytes {
			return nil, errors.New("pdfkit: populated template exceeds the size limit")
		}
		content.WriteString(template[end:match[0]])
		content.WriteString(replacement)
		end = match[1]
	}
	content.WriteString(template[end:])
	return p.FromHTML(ctx, content.String(), options)
}

func (p *Provider) FromHTML(ctx context.Context, content string, options *pdf.Options) ([]byte, error) {
	if len(content) > maxHTMLBytes {
		return nil, errors.New("pdfkit: HTML exceeds the size limit")
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	doc, err := newDocument(options)
	if err != nil {
		return nil, err
	}
	tree, err := html.Parse(strings.NewReader(content))
	if err != nil {
		return nil, errors.New("pdfkit: invalid HTML")
	}
	doc.SetCellMargin(0)
	doc.SetAcceptPageBreakFunc(func() bool {
		if doc.PageNo() >= 500 {
			doc.SetError(errPageLimit)
			return false
		}
		return true
	})
	doc.AddPage()
	left, _, _, _ := doc.GetMargins()
	render := renderer{doc: doc, config: p.config, translate: doc.UnicodeTranslatorFromDescriptor("cp1252"), baseLeft: left}
	if err := render.node(ctx, tree, font{size: p.config.DefaultFontSize}); err != nil {
		return nil, err
	}
	var result bytes.Buffer
	if err := doc.Output(&result); err != nil {
		if errors.Is(err, errPageLimit) {
			return nil, errPageLimit
		}
		return nil, errors.New("pdfkit: could not render the document")
	}
	return result.Bytes(), nil
}

var pageSizes = map[pdf.PageFormat]fpdf.SizeType{
	pdf.A3: {Wd: 841.89, Ht: 1190.55}, pdf.A4: {Wd: 595.28, Ht: 841.89}, pdf.A5: {Wd: 419.53, Ht: 595.28},
	pdf.Letter: {Wd: 612, Ht: 792}, pdf.Legal: {Wd: 612, Ht: 1008}, pdf.Tabloid: {Wd: 792, Ht: 1224},
}

func newDocument(options *pdf.Options) (*fpdf.Fpdf, error) {
	if options == nil {
		options = &pdf.Options{}
	}
	if options.HeaderTemplate != "" || options.FooterTemplate != "" || options.PrintBackground || options.PageRanges != "" || options.Scale != 0 && options.Scale != 1 {
		return nil, pdf.ErrUnsupported
	}
	size, ok := pageSizes[options.Format]
	if !ok {
		size = pageSizes[pdf.A4]
	}
	if options.Width != "" || options.Height != "" {
		size = fpdf.SizeType{Wd: units(options.Width, 0), Ht: units(options.Height, 0)}
	} else if options.Landscape {
		size.Wd, size.Ht = size.Ht, size.Wd
	}
	margins := pdf.Margin{}
	if options.Margin != nil {
		margins = *options.Margin
	}
	left, top := units(margins.Left, 72), units(margins.Top, 72)
	right, bottom := units(margins.Right, 72), units(margins.Bottom, 72)
	if !inRange(size.Wd, 36, 14400) || !inRange(size.Ht, 36, 14400) || !inRange(left+right, 0, size.Wd-18) || !inRange(top+bottom, 0, size.Ht-18) {
		return nil, errors.New("pdfkit: invalid page size or margins")
	}
	doc := fpdf.NewCustom(&fpdf.InitType{UnitStr: "pt", Size: size})
	doc.SetMargins(left, top, right)
	doc.SetAutoPageBreak(true, bottom)
	return doc, nil
}

var unitSyntax = regexp.MustCompile(`^([0-9]+(?:\.[0-9]+)?|\.[0-9]+)\s*(cm|mm|in|px|pt)?$`)

func units(raw string, fallback float64) float64 {
	if raw == "" {
		return fallback
	}
	match := unitSyntax.FindStringSubmatch(strings.TrimSpace(raw))
	if match == nil {
		return math.NaN()
	}
	n, _ := strconv.ParseFloat(match[1], 64)
	switch match[2] {
	case "cm":
		return n * 72 / 2.54
	case "mm":
		return n * 72 / 25.4
	case "in":
		return n * 72
	case "px":
		return n * 0.75
	default:
		return n
	}
}

func inRange(value, minimum, maximum float64) bool { return value >= minimum && value <= maximum }

type font struct {
	size         float64
	bold, italic bool
}

type list struct {
	ordered bool
	index   int
}

type renderer struct {
	doc                       *fpdf.Fpdf
	config                    Config
	translate                 func(string) string
	baseLeft                  float64
	lineStarted, pendingSpace bool
	lists                     []list
}

var headings = map[string]float64{"h1": 28, "h2": 24, "h3": 20, "h4": 16, "h5": 14, "h6": 12}

func (r *renderer) node(ctx context.Context, node *html.Node, style font) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if r.doc.Error() != nil {
		return r.doc.Error()
	}
	if node.Type == html.TextNode {
		r.write(node.Data, style)
		return nil
	}
	block := false
	if node.Type == html.ElementNode {
		switch node.Data {
		case "head", "script", "style", "template":
			return nil
		case "br":
			r.newLine(style, true)
			return nil
		case "hr":
			r.newLine(style, false)
			y := r.doc.GetY()
			width, _ := r.doc.GetPageSize()
			left, _, right, _ := r.doc.GetMargins()
			r.doc.Line(left, y, width-right, y)
			r.newLine(style, true)
			return nil
		case "b", "strong":
			style.bold = true
		case "i", "em":
			style.italic = true
		case "ol", "ul":
			r.newLine(style, false)
			r.lists = append(r.lists, list{ordered: node.Data == "ol"})
			defer func() { r.lists = r.lists[:len(r.lists)-1] }()
		case "li":
			r.newLine(style, false)
			r.startListItem(style)
			defer func() { r.doc.SetLeftMargin(r.baseLeft) }()
			block = true
		case "p", "div", "section", "article", "blockquote":
			block = true
		default:
			if size := headings[node.Data]; size != 0 {
				style.size, style.bold, block = size, true, true
			}
		}
	}
	if block && node.Data != "li" {
		r.newLine(style, false)
	}
	for child := node.FirstChild; child != nil; child = child.NextSibling {
		if err := r.node(ctx, child, style); err != nil {
			return err
		}
	}
	if block {
		r.newLine(style, false)
	}
	return nil
}

func (r *renderer) newLine(style font, force bool) {
	if r.lineStarted || force {
		r.doc.Ln(style.size * r.config.LineHeight)
	}
	r.lineStarted, r.pendingSpace = false, false
}

func (r *renderer) startListItem(style font) {
	left := r.baseLeft + float64(min(len(r.lists), 6))*12
	r.doc.SetLeftMargin(left)
	r.doc.SetX(left)
	marker := "• "
	if len(r.lists) > 0 {
		item := &r.lists[len(r.lists)-1]
		item.index++
		if item.ordered {
			marker = strconv.Itoa(item.index) + ". "
		}
	}
	r.write(marker, style)
}

func (r *renderer) write(raw string, style font) {
	text := strings.Join(strings.Fields(raw), " ")
	first, _ := utf8.DecodeRuneInString(raw)
	last, _ := utf8.DecodeLastRuneInString(raw)
	if text == "" {
		r.pendingSpace = r.pendingSpace || unicode.IsSpace(first)
		return
	}
	if r.lineStarted && (r.pendingSpace || unicode.IsSpace(first)) {
		text = " " + text
	}
	variant := ""
	if style.bold {
		variant += "B"
	}
	if style.italic {
		variant += "I"
	}
	r.doc.SetFont(r.config.DefaultFont, variant, style.size)
	r.doc.Write(style.size*r.config.LineHeight, r.translate(text))
	r.lineStarted, r.pendingSpace = true, unicode.IsSpace(last)
}
