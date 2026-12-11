// Package molecule implements the hosted Molecule PDF service.
package molecule

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"net/http"
	"strings"

	"github.com/molecule-dev/molecule/go/core/pdf"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/hostedwire"
	"github.com/molecule-dev/molecule/go/internal/pdfinfo"
)

const (
	DefaultServicesURL = hostedwire.DefaultServicesURL
	MaxHTMLChars       = 2_000_000
	MaxDocumentBytes   = 8 << 20
	MaxMergeInputs     = 20
	MaxMergeTotalBytes = 24 << 20
	MaxWatermarkChars  = 200
)

// Config configures the endpoint and its project credential.
type Config hostedwire.Config

func (c Config) String() string   { return hostedwire.Config(c).String() }
func (c Config) GoString() string { return c.String() }

// SecretDefinitions describes the project key accepted by this provider.
func SecretDefinitions() []secrets.Definition { return hostedwire.ProjectSecretDefinitions() }

type ServiceError = hostedwire.ServiceError

type Result struct {
	Data      string `json:"data"`
	MIMEType  string `json:"mimeType"`
	PageCount int    `json:"pageCount"`
	Bytes     int    `json:"bytes"`
	document  []byte
}

type Provider struct{ client hostedwire.Client }

var (
	_ pdf.Provider         = (*Provider)(nil)
	_ pdf.MetadataProvider = (*Provider)(nil)
)

func New(config Config) (*Provider, error) {
	client, err := hostedwire.NewClient(hostedwire.Config(config), 40<<20)
	if err != nil {
		return nil, err
	}
	return &Provider{client}, nil
}

func (*Provider) Name() string { return "molecule" }

func (p *Provider) Render(ctx context.Context, html string, options *pdf.Options) (Result, error) {
	if html == "" {
		return Result{}, invalidInput()
	}
	if tooLong(html, MaxHTMLChars) {
		return Result{}, inputTooLarge()
	}
	return p.post(ctx, "/pdf/from-html", struct {
		HTML    string       `json:"html"`
		Options *pdf.Options `json:"options,omitempty"`
	}{html, options})
}

func (p *Provider) FromHTML(ctx context.Context, html string, options *pdf.Options) ([]byte, error) {
	result, err := p.Render(ctx, html, options)
	return result.document, err
}

func (*Provider) FromTemplate(context.Context, string, map[string]any, *pdf.Options) ([]byte, error) {
	return nil, &ServiceError{Status: http.StatusBadRequest, Key: "hostedServices.error.invalidInput",
		Hint: "HTML-escape template values, render the template locally, and pass the HTML to FromHTML."}
}

func (p *Provider) Merge(ctx context.Context, documents [][]byte) ([]byte, error) {
	if len(documents) == 0 {
		return nil, invalidInput()
	}
	if len(documents) > MaxMergeInputs {
		return nil, inputTooLarge()
	}
	total := 0
	for _, document := range documents {
		if err := checkDocument(document); err != nil {
			return nil, err
		}
		total += len(document)
		if total > MaxMergeTotalBytes {
			return nil, inputTooLarge()
		}
	}
	encoded := make([]string, len(documents))
	for i, document := range documents {
		encoded[i] = base64.StdEncoding.EncodeToString(document)
	}
	result, err := p.post(ctx, "/pdf/merge", struct {
		PDFs []string `json:"pdfs"`
	}{encoded})
	return result.document, err
}

func (p *Provider) AddWatermark(ctx context.Context, document []byte, text string, options *pdf.WatermarkOptions) ([]byte, error) {
	if err := checkDocument(document); err != nil {
		return nil, err
	}
	if strings.TrimSpace(text) == "" || tooLong(text, MaxWatermarkChars) {
		return nil, invalidInput()
	}
	result, err := p.post(ctx, "/pdf/watermark", struct {
		PDF     string                `json:"pdf"`
		Text    string                `json:"text"`
		Options *pdf.WatermarkOptions `json:"options,omitempty"`
	}{base64.StdEncoding.EncodeToString(document), text, options})
	return result.document, err
}

func (p *Provider) PageCount(ctx context.Context, document []byte) (int, error) {
	info, err := p.GetMetadata(ctx, document)
	return info.PageCount, err
}

func (*Provider) GetMetadata(ctx context.Context, document []byte) (pdf.Metadata, error) {
	return pdfinfo.Read(ctx, document, 64<<20)
}

func (p *Provider) post(ctx context.Context, path string, input any) (Result, error) {
	result, err := hostedwire.Post[Result](ctx, p.client, path, input)
	if err != nil {
		var refusal *ServiceError
		if errors.As(err, &refusal) {
			refusal.Hint = refusalHint(refusal.Status)
		}
		return Result{}, err
	}
	if result.MIMEType != "application/pdf" || result.PageCount < 1 || result.Bytes < 1 || result.Bytes > 30<<20 ||
		result.Bytes > base64.StdEncoding.DecodedLen(len(result.Data)) {
		return Result{}, &ServiceError{Status: http.StatusBadGateway}
	}
	result.document, err = base64.StdEncoding.Strict().DecodeString(result.Data)
	if err != nil || len(result.document) != result.Bytes || !bytes.HasPrefix(result.document, []byte("%PDF-")) {
		return Result{}, &ServiceError{Status: http.StatusBadGateway}
	}
	return result, nil
}

func refusalHint(status int) string {
	switch status {
	case http.StatusUnauthorized:
		return "Set MOLECULE_API_KEY to an active project API key with broker or broker:pdf scope."
	case http.StatusPaymentRequired:
		return "Enable usage billing on molecule.dev or configure a local PDF provider."
	case http.StatusRequestEntityTooLarge:
		return "Use at most 2,000,000 HTML characters, 8 MiB per document, or 20 merge inputs totaling 24 MiB."
	case http.StatusTooManyRequests:
		return "Slow down and retry after the indicated delay."
	case http.StatusServiceUnavailable:
		return "Retry after the indicated service pause."
	default:
		return ""
	}
}

func tooLong(text string, limit int) bool {
	for _, char := range text {
		limit--
		if char > 0xffff {
			limit--
		}
		if limit < 0 {
			return true
		}
	}
	return false
}

func checkDocument(document []byte) error {
	if len(document) == 0 {
		return invalidInput()
	}
	if len(document) > MaxDocumentBytes {
		return inputTooLarge()
	}
	return nil
}

func invalidInput() error {
	return &ServiceError{Status: http.StatusBadRequest, Key: "hostedServices.error.invalidInput"}
}

func inputTooLarge() error {
	return &ServiceError{Status: http.StatusRequestEntityTooLarge, Key: "hostedServices.error.inputTooLarge",
		Hint: refusalHint(http.StatusRequestEntityTooLarge)}
}
