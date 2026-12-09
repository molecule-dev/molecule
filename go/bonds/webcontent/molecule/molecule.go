// Package molecule supplies Molecule's hosted raw and browser-backed page extraction.
package molecule

import (
	"context"
	"errors"
	"net/http"

	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/core/webcontent"
	"github.com/molecule-dev/molecule/go/internal/hostedwire"
	"github.com/molecule-dev/molecule/go/internal/wiretext"
)

// Config configures the endpoint and its project credential.
type Config hostedwire.Config

func (c Config) String() string   { return hostedwire.Config(c).String() }
func (c Config) GoString() string { return c.String() }

// SecretDefinitions describes the project key accepted by this provider.
func SecretDefinitions() []secrets.Definition { return hostedwire.ProjectSecretDefinitions() }

type ServiceError = hostedwire.ServiceError

type Provider struct{ client hostedwire.Client }

var _ webcontent.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	client, err := hostedwire.NewClient(hostedwire.Config(config), 8<<20)
	if err != nil {
		return nil, err
	}
	return &Provider{client}, nil
}

func (*Provider) Name() string { return "molecule" }

func (p *Provider) Fetch(ctx context.Context, source webcontent.Source, options webcontent.Options) (webcontent.Result, error) {
	return p.post(ctx, "/web-content/fetch", source, options, true)
}

func (p *Provider) Extract(ctx context.Context, source webcontent.Source, options webcontent.Options) (webcontent.Result, error) {
	return p.post(ctx, "/web-content/extract", source, options, false)
}

func (p *Provider) post(ctx context.Context, endpoint string, source webcontent.Source, options webcontent.Options, fetch bool) (webcontent.Result, error) {
	plan, err := webcontent.Validate(source, options, fetch)
	switch {
	case errors.Is(err, webcontent.ErrTooLarge):
		return webcontent.Result{}, &ServiceError{Status: http.StatusRequestEntityTooLarge, Key: "hostedServices.error.inputTooLarge"}
	case err != nil:
		return webcontent.Result{}, &ServiceError{Status: http.StatusBadRequest, Key: "hostedServices.error.invalidInput"}
	}
	if fetch {
		plan.BaseURL = ""
	}
	var opt *webcontent.Options
	if options != (webcontent.Options{}) {
		opt = &options
	}
	result, err := hostedwire.Post[webcontent.Result](ctx, p.client, endpoint, struct {
		webcontent.Source
		Options *webcontent.Options `json:"options,omitempty"`
	}{plan, opt})
	if err != nil {
		return webcontent.Result{}, err
	}
	if _, long := wiretext.Prefix(result.Content, webcontent.MaxContentChars); long || result.Bytes < 0 ||
		result.Format != webcontent.Markdown && result.Format != webcontent.Text ||
		result.Links != nil && len(*result.Links) > webcontent.MaxLinks {
		return webcontent.Result{}, &ServiceError{Status: http.StatusBadGateway}
	}
	if result.Links != nil {
		for _, link := range *result.Links {
			if _, err := webcontent.Validate(webcontent.Source{URL: link.URL}, webcontent.Options{}, true); err != nil {
				return webcontent.Result{}, &ServiceError{Status: http.StatusBadGateway}
			}
			if _, long := wiretext.Prefix(link.Text, webcontent.MaxLinkTextChars); long {
				return webcontent.Result{}, &ServiceError{Status: http.StatusBadGateway}
			}
		}
	}
	return result, nil
}
