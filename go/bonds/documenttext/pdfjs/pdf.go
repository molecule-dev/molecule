// Package pdfjs supplies the in-process PDF text bond with a native Go parser.
package pdfjs

import (
	"bytes"
	"context"
	"errors"
	"strings"

	"github.com/ledongthuc/pdf"
	"github.com/molecule-dev/molecule/go/core/documenttext"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

const (
	MaxTextChars     = documenttext.MaxTextChars
	MaxPages         = documenttext.MaxPages
	MaxPasswordChars = documenttext.MaxPasswordChars
	defaultMaxBytes  = 32 << 20
)

type Config struct {
	MaxTextChars int
	MaxPages     int
	MaxPDFBytes  int
}

type Provider struct{ config Config }

var _ documenttext.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	if config.MaxPages == 0 {
		config.MaxPages = documenttext.MaxPages
	}
	if config.MaxTextChars == 0 {
		config.MaxTextChars = documenttext.MaxTextChars
	}
	if config.MaxPDFBytes == 0 {
		config.MaxPDFBytes = defaultMaxBytes
	}
	if config.MaxPages < 1 || config.MaxPages > documenttext.MaxPages || config.MaxTextChars < 1 ||
		config.MaxTextChars > documenttext.MaxTextChars || config.MaxPDFBytes < 1 || config.MaxPDFBytes > 64<<20 {
		return nil, documenttext.ErrInput
	}
	return &Provider{config}, nil
}

func (*Provider) Name() string { return "pdfjs" }

func (p *Provider) Extract(ctx context.Context, input documenttext.Input, options documenttext.Options) (out documenttext.Result, err error) {
	if p == nil || documenttext.Validate(input, options) != nil || len(input.Data) > p.config.MaxPDFBytes {
		return documenttext.Result{}, documenttext.ErrInput
	}
	if err := ctx.Err(); err != nil {
		return documenttext.Result{}, err
	}
	defer func() {
		if recover() != nil {
			out = documenttext.Result{}
			err = ctx.Err()
			if err == nil {
				err = documenttext.ErrPDF
			}
		}
	}()
	var password func() string
	if input.Password != nil {
		value := *input.Password
		password = func() string {
			next := value
			value = ""
			return next
		}
	}
	reader, err := pdf.NewReaderEncrypted(contextReader{ctx: ctx, data: bytes.NewReader(input.Data)}, int64(len(input.Data)), password)
	if ctxErr := ctx.Err(); ctxErr != nil {
		return documenttext.Result{}, ctxErr
	}
	if errors.Is(err, pdf.ErrInvalidPassword) {
		return documenttext.Result{}, documenttext.ErrPassword
	}
	if err != nil {
		return documenttext.Result{}, documenttext.ErrPDF
	}
	limit := options.MaxPages
	if limit == 0 {
		limit = p.config.MaxPages
	}
	count := reader.NumPage()
	if err := ctx.Err(); err != nil {
		return documenttext.Result{}, err
	}
	if count < 1 {
		return documenttext.Result{}, documenttext.ErrPDF
	}
	pages := make([]documenttext.Page, 0, min(count, limit))
	for number := 1; number <= min(count, limit); number++ {
		if err := ctx.Err(); err != nil {
			return documenttext.Result{}, err
		}
		page := reader.Page(number)
		if err := ctx.Err(); err != nil {
			return documenttext.Result{}, err
		}
		if page.V.IsNull() {
			return documenttext.Result{}, documenttext.ErrPDF
		}
		raw, err := page.GetPlainText(nil)
		if ctxErr := ctx.Err(); ctxErr != nil {
			return documenttext.Result{}, ctxErr
		}
		if err != nil {
			return documenttext.Result{}, documenttext.ErrPDF
		}
		// The native parser emits line moves around the first and last text
		// blocks, even when the page carries no text on those lines.
		pages = append(pages, documenttext.Page{PageNumber: number, Text: strings.Trim(raw, "\n")})
	}
	info := metadata(reader)
	if err := ctx.Err(); err != nil {
		return documenttext.Result{}, err
	}
	return documenttext.DocumentText(pages, count, p.config.MaxTextChars, options.IncludePages == nil || *options.IncludePages, info), nil
}

type contextReader struct {
	ctx  context.Context
	data *bytes.Reader
}

func (reader contextReader) ReadAt(buffer []byte, offset int64) (int, error) {
	if err := reader.ctx.Err(); err != nil {
		return 0, err
	}
	return reader.data.ReadAt(buffer, offset)
}

func metadata(reader *pdf.Reader) (value *documenttext.Info) {
	defer func() {
		_ = recover()
	}()
	dict := reader.Trailer().Key("Info")
	field := func(name string) string {
		text, _ := documenttext.Prefix(strings.TrimFunc(dict.Key(name).Text(), validation.JavaScriptWhitespace), 2000)
		return text
	}
	info := documenttext.Info{Title: field("Title"), Author: field("Author"), Subject: field("Subject"),
		Creator: field("Creator"), Producer: field("Producer")}
	if info == (documenttext.Info{}) {
		return nil
	}
	return &info
}
