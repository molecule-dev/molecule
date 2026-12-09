// Package molecule supplies Molecule's hosted image recognition service.
package molecule

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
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

type recognitionResponse struct {
	Text  *string `json:"text"`
	Pages []struct {
		ocr.Page
		Text *string `json:"text"`
	} `json:"pages"`
}

func (p *Provider) Recognize(ctx context.Context, input ocr.Input, options ocr.Options) (ocr.Result, error) {
	if len(input.Data) > MaxImageBytes {
		return ocr.Result{}, &ServiceError{Status: http.StatusRequestEntityTooLarge, Key: "hostedServices.error.inputTooLarge",
			Hint: refusalHint(http.StatusRequestEntityTooLarge)}
	}
	switch input.MIMEType {
	case "image/png", "image/jpeg", "image/webp", "image/gif":
	default:
		return ocr.Result{}, &ServiceError{Status: http.StatusBadRequest, Key: "hostedServices.error.invalidInput"}
	}
	if len(input.Data) == 0 || http.DetectContentType(input.Data) != input.MIMEType || len(options.Language) > 128 {
		return ocr.Result{}, &ServiceError{Status: http.StatusBadRequest, Key: "hostedServices.error.invalidInput"}
	}
	raw, err := hostedwire.PostWithKnownErrors[json.RawMessage](ctx, p.client, "/ocr/recognize", struct {
		Image    string `json:"image"`
		MIMEType string `json:"mimeType"`
		Language string `json:"language,omitempty"`
	}{base64.StdEncoding.EncodeToString(input.Data), input.MIMEType, options.Language})
	if err != nil {
		var refusal *ServiceError
		if errors.As(err, &refusal) {
			refusal.Hint = refusalHint(refusal.Status)
		}
		return ocr.Result{}, err
	}
	if !bytes.HasPrefix(bytes.TrimSpace(raw), []byte("{")) {
		return ocr.Result{}, &ServiceError{Status: http.StatusBadGateway, Key: "hostedServices.error.upstreamFailed"}
	}
	var value recognitionResponse
	invalidResponse := &ServiceError{Status: http.StatusBadGateway, Key: "hostedServices.error.invalidResponse"}
	if json.Unmarshal(raw, &value) != nil || value.Text == nil || len(value.Pages) != 1 {
		return ocr.Result{}, invalidResponse
	}
	page := value.Pages[0]
	if page.PageNumber != 1 || page.Text == nil || *page.Text != *value.Text ||
		page.Confidence != nil && (*page.Confidence < 0 || *page.Confidence > 1) {
		return ocr.Result{}, invalidResponse
	}
	page.Page.Text = *page.Text
	return ocr.Result{Text: *value.Text, Pages: []ocr.Page{page.Page}}, nil
}

func refusalHint(status int) string {
	switch status {
	case http.StatusUnauthorized:
		return "Set MOLECULE_API_KEY to an active project API key with broker or broker:ocr scope."
	case http.StatusPaymentRequired:
		return "Enable usage billing on molecule.dev or configure a local OCR provider."
	case http.StatusRequestEntityTooLarge:
		return "Use images up to 8 MiB per recognition."
	case http.StatusTooManyRequests:
		return "Slow down and retry after the indicated delay."
	case http.StatusServiceUnavailable:
		return "Retry after the indicated service pause."
	default:
		return ""
	}
}
