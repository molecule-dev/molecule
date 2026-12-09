// Package molecule supplies Molecule's hosted PDF text extraction service.
package molecule

import (
	"context"
	"encoding/base64"
	"errors"
	"net/http"

	"github.com/molecule-dev/molecule/go/core/documenttext"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/hostedwire"
)

const MaxPDFBytes = 8 << 20

var serviceErrorKeys = []string{
	"hostedServices.error.invalidInput",
	"hostedServices.error.inputTooLarge",
	"hostedServices.error.tokenInvalid",
	"hostedServices.error.invalidResponse",
	"broker.error.capacityPaused",
	"broker.error.budgetExceeded",
	"broker.error.rateLimited",
	"broker.error.disabled",
	"broker.error.scopeInsufficient",
}

// Config configures the endpoint and its project credential.
type Config hostedwire.Config

func (c Config) String() string   { return hostedwire.Config(c).String() }
func (c Config) GoString() string { return c.String() }

// SecretDefinitions describes the project key accepted by this provider.
func SecretDefinitions() []secrets.Definition { return hostedwire.ProjectSecretDefinitions() }

type ServiceError = hostedwire.ServiceError

type Provider struct {
	client hostedwire.Client
}

var _ documenttext.Provider = (*Provider)(nil)

func New(cfg Config) (*Provider, error) {
	client, err := hostedwire.NewClient(hostedwire.Config(cfg), 8<<20)
	if err != nil {
		return nil, err
	}
	return &Provider{client}, nil
}

func (*Provider) Name() string { return "molecule" }

type fields struct {
	Password     *string `json:"password,omitempty"`
	MaxPages     int     `json:"maxPages,omitempty"`
	IncludePages *bool   `json:"includePages,omitempty"`
}

type extractionResponse struct {
	documenttext.Result
	Text *string `json:"text"`
}

func (p *Provider) Extract(ctx context.Context, input documenttext.Input, options documenttext.Options) (documenttext.Result, error) {
	if len(input.Data) > MaxPDFBytes {
		return documenttext.Result{}, &ServiceError{Status: http.StatusRequestEntityTooLarge, Key: "hostedServices.error.inputTooLarge",
			Hint: refusalHint(http.StatusRequestEntityTooLarge)}
	}
	if documenttext.Validate(input, options) != nil {
		return documenttext.Result{}, &ServiceError{Status: http.StatusBadRequest, Key: "hostedServices.error.invalidInput"}
	}
	var opt *fields
	if input.Password != nil || options.MaxPages > 0 || options.IncludePages != nil {
		opt = &fields{Password: input.Password, MaxPages: options.MaxPages, IncludePages: options.IncludePages}
	}
	wire, err := hostedwire.Post[extractionResponse](ctx, p.client, "/pdf/to-text", struct {
		PDF     string  `json:"pdf"`
		Options *fields `json:"options,omitempty"`
	}{base64.StdEncoding.EncodeToString(input.Data), opt}, serviceErrorKeys...)
	if err != nil {
		var refusal *ServiceError
		if errors.As(err, &refusal) {
			refusal.Hint = refusalHint(refusal.Status)
		}
		return documenttext.Result{}, err
	}
	value := wire.Result
	if wire.Text == nil {
		return rejectedResponse()
	}
	value.Text = *wire.Text
	if value.PageCount < 1 || value.PagesOmitted < 0 || len(value.Pages) > documenttext.MaxPages ||
		value.PageCount-value.PagesOmitted != len(value.Pages) {
		return rejectedResponse()
	}
	if _, tooLong := documenttext.Prefix(value.Text, documenttext.MaxTextChars); tooLong {
		return rejectedResponse()
	}
	for i, page := range value.Pages {
		if page.PageNumber != i+1 {
			return rejectedResponse()
		}
	}
	if value.Pages == nil {
		value.Pages = []documenttext.Page{}
	}
	return value, nil
}

func rejectedResponse() (documenttext.Result, error) {
	return documenttext.Result{}, &ServiceError{Status: http.StatusBadGateway, Key: "hostedServices.error.upstreamFailed"}
}

func refusalHint(status int) string {
	switch status {
	case http.StatusUnauthorized:
		return "Set MOLECULE_API_KEY to an active project API key with broker or broker:pdf scope."
	case http.StatusPaymentRequired:
		return "Enable usage billing on molecule.dev or use a local document text provider."
	case http.StatusRequestEntityTooLarge:
		return "Use documents up to 8 MiB and extract at most 500,000 characters."
	case http.StatusTooManyRequests:
		return "Slow down and retry after the indicated delay."
	case http.StatusServiceUnavailable:
		return "Retry after the indicated service pause."
	default:
		return ""
	}
}
