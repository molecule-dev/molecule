//go:build !js

// Package puppeteer prints browser-rendered HTML to PDF and edits the result locally.
package puppeteer

import (
	"bytes"
	"context"
	"errors"
	"math"
	"os/exec"
	"regexp"
	"strconv"
	"strings"

	"github.com/chromedp/cdproto/cdp"
	cdpio "github.com/chromedp/cdproto/io"
	"github.com/chromedp/cdproto/page"
	"github.com/chromedp/chromedp"
	"github.com/molecule-dev/molecule/go/bonds/pdf/pdfkit"
	"github.com/molecule-dev/molecule/go/core/pdf"
	"github.com/molecule-dev/molecule/go/internal/browsercapture"
	"github.com/molecule-dev/molecule/go/internal/pdftemplate"
)

const maxPDFBytes = 32 << 20

type BrowserConfig = browsercapture.Config

type Config struct {
	Browser                BrowserConfig
	PopplerPath            string
	TemplateOpenDelimiter  string
	TemplateCloseDelimiter string
}

type Provider struct {
	*pdfkit.Provider
	browser      *browsercapture.Browser
	placeholders *regexp.Regexp
	poppler      string
}

var (
	_ pdf.Provider         = (*Provider)(nil)
	_ pdf.MetadataProvider = (*Provider)(nil)
	_ pdf.ImageProvider    = (*Provider)(nil)
)

func New(config Config) (*Provider, error) {
	browser, err := browsercapture.New(config.Browser)
	if err != nil {
		return nil, err
	}
	pattern, err := pdftemplate.Pattern(config.TemplateOpenDelimiter, config.TemplateCloseDelimiter)
	if err != nil {
		return nil, err
	}
	editor, err := pdfkit.New(pdfkit.Config{})
	if err != nil {
		return nil, err
	}
	var raster string
	if config.PopplerPath != "" {
		raster, err = exec.LookPath(config.PopplerPath)
		if err != nil {
			return nil, errors.New("puppeteer pdf: invalid Poppler executable")
		}
	} else {
		raster, _ = exec.LookPath("pdftoppm")
	}
	return &Provider{Provider: editor, browser: browser, placeholders: pattern, poppler: raster}, nil
}

func (*Provider) Name() string { return "puppeteer" }

// Close releases the provider's shared Chromium process.
func (p *Provider) Close() error { return p.browser.Close() }

func (p *Provider) FromTemplate(ctx context.Context, template string, values map[string]any, options *pdf.Options) ([]byte, error) {
	content, err := pdftemplate.Fill(ctx, p.placeholders, template, values)
	if err != nil {
		return nil, err
	}
	return p.FromHTML(ctx, content, options)
}

func (p *Provider) FromHTML(ctx context.Context, source string, options *pdf.Options) ([]byte, error) {
	if len(source) > pdftemplate.MaxHTMLBytes {
		return nil, pdf.ErrDocument
	}
	if source == "" {
		source = "<!doctype html>"
	}
	params, err := printOptions(options)
	if err != nil {
		return nil, err
	}
	job := browsercapture.Job{HTML: source, Width: 800, Height: 600, Scale: 1}
	return browsercapture.Run(ctx, p.browser, job, func(ctx context.Context, target *chromedp.Target) ([]byte, error) {
		if _, err := chromedp.Evaluate[bool](`document.fonts.ready.then(() => true)`, chromedp.EvalAwaitPromise)(ctx, target); err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			return nil, browsercapture.ErrRender
		}
		printed, err := cdp.Call(ctx, target, page.PrintToPDF, params)
		if err != nil || printed.Stream == "" {
			return nil, browsercapture.ErrRender
		}
		defer func() { _, _ = cdp.Call(ctx, target, cdpio.Close, cdpio.CloseParams{Handle: printed.Stream}) }()
		var output bytes.Buffer
		for {
			chunk, err := cdp.Call(ctx, target, cdpio.Read, cdpio.ReadParams{Handle: printed.Stream, Size: 256 << 10})
			if err != nil || (len(chunk.Data) == 0 && !chunk.EOF) {
				return nil, browsercapture.ErrRender
			}
			if len(chunk.Data) > maxPDFBytes-output.Len() {
				return nil, pdf.ErrDocument
			}
			output.Write(chunk.Data)
			if chunk.EOF {
				break
			}
		}
		if !bytes.HasPrefix(output.Bytes(), []byte("%PDF-")) || !bytes.HasSuffix(bytes.TrimSpace(output.Bytes()), []byte("%%EOF")) {
			return nil, pdf.ErrDocument
		}
		return output.Bytes(), nil
	})
}

var paperInches = map[pdf.PageFormat][2]float64{
	pdf.A3: {297.0 / 25.4, 420.0 / 25.4}, pdf.A4: {210.0 / 25.4, 297.0 / 25.4}, pdf.A5: {148.0 / 25.4, 210.0 / 25.4},
	pdf.Letter: {8.5, 11}, pdf.Legal: {8.5, 14}, pdf.Tabloid: {11, 17},
}

var lengthSyntax = regexp.MustCompile(`^([0-9]+(?:\.[0-9]+)?|\.[0-9]+)\s*(cm|mm|in|px|pt)?$`)
var rangeSyntax = regexp.MustCompile(`^[\d,\- ]{0,200}$`)

func inches(raw string, fallback float64) float64 {
	if raw == "" {
		return fallback
	}
	match := lengthSyntax.FindStringSubmatch(strings.ToLower(strings.TrimSpace(raw)))
	if match == nil {
		return math.NaN()
	}
	value, _ := strconv.ParseFloat(match[1], 64)
	switch match[2] {
	case "in":
		return value
	case "cm":
		return value / 2.54
	case "mm":
		return value / 25.4
	case "pt":
		return value / 72
	default:
		return value / 96
	}
}

func printOptions(options *pdf.Options) (page.PrintToPDFParams, error) {
	if options == nil {
		options = &pdf.Options{}
	}
	size := paperInches[pdf.A4]
	if options.Format != "" {
		var known bool
		size, known = paperInches[options.Format]
		if !known {
			return page.PrintToPDFParams{}, pdf.ErrDocument
		}
	}
	width, height := inches(options.Width, size[0]), inches(options.Height, size[1])
	if !(width >= .5 && width <= 100 && height >= .5 && height <= 100) ||
		(options.Scale != 0 && !(options.Scale >= .1 && options.Scale <= 2)) || !rangeSyntax.MatchString(options.PageRanges) ||
		len(options.HeaderTemplate)+len(options.FooterTemplate) > 1<<20 {
		return page.PrintToPDFParams{}, pdf.ErrDocument
	}
	margin := pdf.Margin{}
	if options.Margin != nil {
		margin = *options.Margin
	}
	left, top := inches(margin.Left, 0), inches(margin.Top, 0)
	right, bottom := inches(margin.Right, 0), inches(margin.Bottom, 0)
	contentWidth, contentHeight := width, height
	if options.Landscape {
		contentWidth, contentHeight = height, width
	}
	if !(left+right < contentWidth && top+bottom < contentHeight) {
		return page.PrintToPDFParams{}, pdf.ErrDocument
	}
	displayHeaderFooter := options.HeaderTemplate != "" || options.FooterTemplate != ""
	tagged := true
	return page.PrintToPDFParams{
		PaperWidth: width, PaperHeight: height, Scale: options.Scale, Landscape: &options.Landscape, PrintBackground: &options.PrintBackground,
		MarginTop: &top, MarginRight: &right, MarginBottom: &bottom, MarginLeft: &left, PageRanges: options.PageRanges,
		HeaderTemplate: options.HeaderTemplate, FooterTemplate: options.FooterTemplate, DisplayHeaderFooter: &displayHeaderFooter,
		GenerateTaggedPDF: &tagged, TransferMode: page.PrintToPDFTransferModeReturnAsStream,
	}, nil
}
