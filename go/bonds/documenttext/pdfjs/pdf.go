// Package pdfjs supplies the in-process PDF text bond with a native Go parser.
package pdfjs

import (
	"bytes"
	"context"
	"crypto/aes"
	"encoding/binary"
	"errors"
	"strings"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/ledongthuc/pdf"
	"github.com/molecule-dev/molecule/go/core/documenttext"
	"github.com/molecule-dev/molecule/go/utilities/validation"
	"github.com/pdfcpu/pdfcpu/pkg/api"
	"github.com/pdfcpu/pdfcpu/pkg/pdfcpu"
	"github.com/pdfcpu/pdfcpu/pkg/pdfcpu/model"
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
	if err != nil && (err.Error() == "malformed PDF: 256-bit encryption key" || strings.HasPrefix(err.Error(), "unsupported PDF: encryption ")) {
		reader, err = openEncryptedPDF(ctx, input, p.config.MaxPDFBytes)
	}
	if ctxErr := ctx.Err(); ctxErr != nil {
		return documenttext.Result{}, ctxErr
	}
	if errors.Is(err, pdf.ErrInvalidPassword) || errors.Is(err, pdfcpu.ErrWrongPassword) || errors.Is(err, pdfcpu.ErrOwnerPasswordRequired) {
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
		text := pageText(ctx, page)
		if ctxErr := ctx.Err(); ctxErr != nil {
			return documenttext.Result{}, ctxErr
		}
		pages = append(pages, documenttext.Page{PageNumber: number, Text: text})
	}
	info := metadata(reader)
	if err := ctx.Err(); err != nil {
		return documenttext.Result{}, err
	}
	return documenttext.DocumentText(pages, count, p.config.MaxTextChars, options.IncludePages == nil || *options.IncludePages, info), nil
}

// The native text parser handles older PDF encryption. Open newer encryption
// with the caller's password, then feed the bounded plaintext PDF to the same parser.
func openEncryptedPDF(ctx context.Context, input documenttext.Input, limit int) (*pdf.Reader, error) {
	config := model.NewStatelessConfiguration()
	config.Offline = true
	config.PreserveInfoDict = true
	if input.Password != nil {
		config.UserPW, config.OwnerPW = *input.Password, *input.Password
	}
	output := decryptedPDF{limit: limit}
	if err := api.Decrypt(ctx, bytes.NewReader(input.Data), &output, config); err != nil {
		return nil, err
	}
	return pdf.NewReader(contextReader{ctx: ctx, data: bytes.NewReader(output.buffer.Bytes())}, int64(output.buffer.Len()))
}

type decryptedPDF struct {
	buffer bytes.Buffer
	limit  int
}

func (pdf *decryptedPDF) Write(data []byte) (int, error) {
	if len(data) > pdf.limit-pdf.buffer.Len() {
		return 0, documenttext.ErrPDF
	}
	return pdf.buffer.Write(data)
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
	encrypted := reader.Trailer().Key("Encrypt")
	stringFilter := encrypted.Key("StrF").Name()
	aesStrings := encrypted.Key("CF").Key(stringFilter).Key("CFM").Name() == "AESV2"
	field := func(name string) string {
		entry := dict.Key(name)
		if entry.Kind() != pdf.String {
			return ""
		}
		raw := entry.RawString()
		if aesStrings {
			raw = unpadMetadataString(raw)
		}
		text, _ := documenttext.Prefix(strings.TrimFunc(decodeMetadataString(raw), validation.JavaScriptWhitespace), 2000)
		return text
	}
	info := documenttext.Info{Title: field("Title"), Author: field("Author"), Subject: field("Subject"),
		Creator: field("Creator"), Producer: field("Producer")}
	if info == (documenttext.Info{}) {
		return nil
	}
	return &info
}

// The native parser leaves CBC padding on AESV2 strings.
func unpadMetadataString(raw string) string {
	if len(raw) == 0 || len(raw)%aes.BlockSize != 0 {
		return raw
	}
	padding := int(raw[len(raw)-1])
	if padding < 1 || padding > aes.BlockSize {
		return raw
	}
	end := len(raw) - padding
	for index := end; index < len(raw); index++ {
		if raw[index] != byte(padding) {
			return raw
		}
	}
	return raw[:end]
}

func decodeMetadataString(raw string) string {
	if body, found := strings.CutPrefix(raw, "\xef\xbb\xbf"); found && utf8.ValidString(body) {
		return body
	}
	var byteOrder binary.ByteOrder
	switch {
	case strings.HasPrefix(raw, "\xfe\xff"):
		byteOrder = binary.BigEndian
	case strings.HasPrefix(raw, "\xff\xfe"):
		byteOrder = binary.LittleEndian
	}
	if byteOrder != nil {
		units := make([]uint16, (len(raw)-2)/2)
		for index := range units {
			units[index] = byteOrder.Uint16([]byte(raw[2+2*index : 4+2*index]))
		}
		return string(utf16.Decode(units))
	}
	// PDFDocEncoding assigns these characters differently from ISO-8859-1.
	accents := []rune("˘ˇˆ˙˝˛˚˜")
	symbols := []rune("•†‡…—–ƒ⁄‹›−‰„“”‘’‚™ﬁﬂŁŒŠŸŽıłœšž")
	var text strings.Builder
	for index := 0; index < len(raw); index++ {
		value := raw[index]
		switch {
		case value >= 0x18 && value <= 0x1f:
			text.WriteRune(accents[value-0x18])
		case value >= 0x80 && value <= 0x9e:
			text.WriteRune(symbols[value-0x80])
		case value == 0xa0:
			text.WriteRune('€')
		default:
			text.WriteRune(rune(value))
		}
	}
	return text.String()
}
