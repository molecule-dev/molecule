// Package molecule supplies Molecule's hosted PDF text extraction service.
package molecule

import (
	"context"
	"encoding/base64"
	"net/http"

	"github.com/molecule-dev/molecule/go/core/documenttext"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/hostedwire"
)

const MaxPDFBytes = 8 << 20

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
	client, err := hostedwire.NewClient(hostedwire.Config(cfg), 16<<20)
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

func (p *Provider) Extract(ctx context.Context, input documenttext.Input, options documenttext.Options) (documenttext.Result, error) {
	if len(input.Data) > MaxPDFBytes {
		return documenttext.Result{}, &ServiceError{Status: http.StatusRequestEntityTooLarge, Key: "hostedServices.error.inputTooLarge"}
	}
	if documenttext.Validate(input, options) != nil {
		return documenttext.Result{}, &ServiceError{Status: http.StatusBadRequest, Key: "hostedServices.error.invalidInput"}
	}
	var opt *fields
	if input.Password != nil || options.MaxPages > 0 || options.IncludePages != nil {
		opt = &fields{Password: input.Password, MaxPages: options.MaxPages, IncludePages: options.IncludePages}
	}
	value, err := hostedwire.Post[documenttext.Result](ctx, p.client, "/pdf/to-text", struct {
		PDF     string  `json:"pdf"`
		Options *fields `json:"options,omitempty"`
	}{base64.StdEncoding.EncodeToString(input.Data), opt})
	if err != nil {
		return documenttext.Result{}, err
	}
	if value.PageCount < 1 || value.PagesOmitted < 0 || len(value.Pages) > documenttext.MaxPages ||
		value.PageCount-value.PagesOmitted != len(value.Pages) {
		return documenttext.Result{}, &ServiceError{Status: http.StatusBadGateway}
	}
	if _, tooLong := documenttext.Prefix(value.Text, documenttext.MaxTextChars); tooLong {
		return documenttext.Result{}, &ServiceError{Status: http.StatusBadGateway}
	}
	for i, page := range value.Pages {
		if page.PageNumber != i+1 {
			return documenttext.Result{}, &ServiceError{Status: http.StatusBadGateway}
		}
	}
	if value.Pages == nil {
		value.Pages = []documenttext.Page{}
	}
	return value, nil
}
