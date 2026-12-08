// Package molecule captures screenshots using the Molecule hosted service.
package molecule

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"net/http"

	"github.com/molecule-dev/molecule/go/core/screenshots"
	"github.com/molecule-dev/molecule/go/internal/hostedwire"
	"github.com/molecule-dev/molecule/go/internal/screenshotwire"
)

type Config = hostedwire.Config
type ServiceError = hostedwire.ServiceError

type Result struct {
	Data     string `json:"data"`
	MIMEType string `json:"mimeType"`
	Width    int    `json:"width"`
	Height   int    `json:"height"`
	Bytes    int    `json:"bytes"`
	image    []byte
}

func (r Result) Image() []byte { return bytes.Clone(r.image) }

type Provider struct{ client hostedwire.Client }

var _ screenshots.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	client, err := hostedwire.NewClient(config, 18<<20)
	if err != nil {
		return nil, err
	}
	return &Provider{client}, nil
}

func (*Provider) Name() string { return "molecule" }

func (p *Provider) Capture(ctx context.Context, source screenshots.Source, options *screenshots.Options) ([]byte, error) {
	result, err := p.CaptureWithMeta(ctx, source, options)
	if err != nil {
		return nil, err
	}
	return result.image, nil
}

func (p *Provider) CaptureWithMeta(ctx context.Context, source screenshots.Source, options *screenshots.Options) (Result, error) {
	plan, err := screenshotwire.Prepare(source, options, true)
	if errors.Is(err, screenshotwire.ErrLarge) {
		return Result{}, &ServiceError{Status: http.StatusRequestEntityTooLarge, Key: "hostedServices.error.inputTooLarge"}
	}
	if err != nil {
		return Result{}, &ServiceError{Status: http.StatusBadRequest, Key: "hostedServices.error.invalidInput"}
	}
	result, err := hostedwire.Post[Result](ctx, p.client, "/screenshots/capture", struct {
		screenshots.Source
		Options *screenshots.Options `json:"options,omitempty"`
	}{source, options})
	if err != nil {
		return Result{}, err
	}
	if result.Bytes < 1 || result.Bytes > screenshotwire.MaxBytes || base64.StdEncoding.EncodedLen(result.Bytes) != len(result.Data) {
		return Result{}, invalidResponse()
	}
	decoded, err := base64.StdEncoding.Strict().DecodeString(result.Data)
	if err != nil || len(decoded) != result.Bytes {
		return Result{}, invalidResponse()
	}
	width, height, format, err := screenshotwire.ImageDimensions(decoded)
	if err != nil || format != plan.Format || width != result.Width || height != result.Height || result.MIMEType != "image/"+string(format) {
		return Result{}, invalidResponse()
	}
	result.image = decoded
	return result, nil
}

func invalidResponse() error { return &ServiceError{Status: http.StatusBadGateway} }
