// Package molecule supplies Molecule's hosted image recognition service.
package molecule

import (
	"context"
	"encoding/base64"
	"net/http"

	"github.com/molecule-dev/molecule/go/core/ocr"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/hostedwire"
)

const MaxImageBytes = 8 << 20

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

var _ ocr.Provider = (*Provider)(nil)

func New(cfg Config) (*Provider, error) {
	client, err := hostedwire.NewClient(hostedwire.Config(cfg), 8<<20)
	if err != nil {
		return nil, err
	}
	return &Provider{client}, nil
}

func (*Provider) Name() string { return "molecule" }

func (p *Provider) Recognize(ctx context.Context, input ocr.Input, options ocr.Options) (ocr.Result, error) {
	if len(input.Data) > MaxImageBytes {
		return ocr.Result{}, &ServiceError{Status: http.StatusRequestEntityTooLarge, Key: "hostedServices.error.inputTooLarge"}
	}
	switch input.MIMEType {
	case "image/png", "image/jpeg", "image/webp", "image/gif":
	default:
		return ocr.Result{}, &ServiceError{Status: http.StatusBadRequest, Key: "hostedServices.error.invalidInput"}
	}
	if len(input.Data) == 0 || http.DetectContentType(input.Data) != input.MIMEType || len(options.Language) > 128 {
		return ocr.Result{}, &ServiceError{Status: http.StatusBadRequest, Key: "hostedServices.error.invalidInput"}
	}
	value, err := hostedwire.Post[ocr.Result](ctx, p.client, "/ocr/recognize", struct {
		Image    string `json:"image"`
		MIMEType string `json:"mimeType"`
		Language string `json:"language,omitempty"`
	}{base64.StdEncoding.EncodeToString(input.Data), input.MIMEType, options.Language})
	if err != nil {
		return ocr.Result{}, err
	}
	if len(value.Pages) != 1 || value.Pages[0].PageNumber != 1 || value.Pages[0].Text != value.Text {
		return ocr.Result{}, &ServiceError{Status: http.StatusBadGateway}
	}
	confidence := value.Pages[0].Confidence
	if confidence != nil && (*confidence < 0 || *confidence > 1) {
		return ocr.Result{}, &ServiceError{Status: http.StatusBadGateway}
	}
	return value, nil
}
