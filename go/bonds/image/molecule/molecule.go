// Package molecule provides Molecule's hosted image transformation service.
package molecule

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"net/http"
	"time"

	bondimage "github.com/molecule-dev/molecule/go/core/image"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/hostedwire"
	"github.com/molecule-dev/molecule/go/internal/imagewire"
)

const (
	DefaultServicesURL = hostedwire.DefaultServicesURL
	MaxImageBytes      = 8 << 20
	MaxOperations      = 6
)

// Config configures the endpoint and its project credential.
type Config hostedwire.Config

func (c Config) String() string   { return hostedwire.Config(c).String() }
func (c Config) GoString() string { return c.String() }

// SecretDefinitions describes the project key accepted by this provider.
func SecretDefinitions() []secrets.Definition { return hostedwire.ProjectSecretDefinitions() }

type ServiceError = hostedwire.ServiceError

type Result struct {
	Data     string `json:"data"`
	MIMEType string `json:"mimeType"`
	Width    int    `json:"width"`
	Height   int    `json:"height"`
	Format   string `json:"format"`
	Bytes    int    `json:"bytes"`
	image    []byte
}

func (r Result) Image() []byte { return bytes.Clone(r.image) }

type Operation struct{ wire any }

func ResizeOp(options bondimage.ResizeOptions) Operation {
	return Operation{struct {
		Op string `json:"op"`
		bondimage.ResizeOptions
	}{"resize", options}}
}

func CropOp(options bondimage.CropOptions) Operation {
	return Operation{struct {
		Op string `json:"op"`
		bondimage.CropOptions
	}{"crop", options}}
}

func ConvertOp(format bondimage.Format, quality int) Operation {
	return Operation{struct {
		Op      string           `json:"op"`
		Format  bondimage.Format `json:"format"`
		Quality int              `json:"quality,omitempty"`
	}{"convert", format, quality}}
}

func ThumbnailOp(size int) Operation {
	return Operation{struct {
		Op   string `json:"op"`
		Size int    `json:"size"`
	}{"thumbnail", size}}
}

func OptimizeOp(options bondimage.OptimizeOptions) Operation {
	return Operation{struct {
		Op string `json:"op"`
		bondimage.OptimizeOptions
	}{"optimize", options}}
}

func RotateOp(options bondimage.RotateOptions) Operation {
	return Operation{struct {
		Op string `json:"op"`
		bondimage.RotateOptions
	}{"rotate", options}}
}

func FlipOp() Operation {
	return Operation{struct {
		Op string `json:"op"`
	}{"flip"}}
}
func FlopOp() Operation {
	return Operation{struct {
		Op string `json:"op"`
	}{"flop"}}
}

type Provider struct{ client hostedwire.Client }

var (
	_ bondimage.Provider = (*Provider)(nil)
	_ bondimage.Rotator  = (*Provider)(nil)
	_ bondimage.Flipper  = (*Provider)(nil)
	_ bondimage.Flopper  = (*Provider)(nil)
)

func New(config Config) (*Provider, error) {
	if config.Timeout == 0 {
		config.Timeout = 30 * time.Second
	}
	client, err := hostedwire.NewClient(hostedwire.Config(config), 40<<20)
	if err != nil {
		return nil, err
	}
	return &Provider{client}, nil
}

func (*Provider) Name() string { return "molecule" }

func (p *Provider) Transform(ctx context.Context, input []byte, operations []Operation) (Result, error) {
	if len(input) == 0 {
		return Result{}, invalidInput()
	}
	if len(input) > MaxImageBytes || len(operations) > MaxOperations {
		return Result{}, &ServiceError{Status: http.StatusRequestEntityTooLarge, Key: "hostedServices.error.inputTooLarge",
			Hint: refusalHint(http.StatusRequestEntityTooLarge)}
	}
	if len(operations) == 0 {
		return Result{}, invalidInput()
	}
	steps := make([]any, len(operations))
	for i, operation := range operations {
		if operation.wire == nil {
			return Result{}, invalidInput()
		}
		steps[i] = operation.wire
	}
	result, err := hostedwire.Post[Result](ctx, p.client, "/image/transform", struct {
		Image string `json:"image"`
		Ops   []any  `json:"ops"`
	}{base64.StdEncoding.EncodeToString(input), steps})
	if err != nil {
		var refusal *ServiceError
		if errors.As(err, &refusal) {
			refusal.Hint = refusalHint(refusal.Status)
		}
		return Result{}, err
	}
	format := bondimage.Format(result.Format)
	if mime := imagewire.MIME(format); mime == "" || mime != result.MIMEType || result.Width < 1 || result.Height < 1 ||
		result.Bytes < 1 || result.Bytes > 30<<20 || result.Bytes > base64.StdEncoding.DecodedLen(len(result.Data)) {
		return Result{}, &ServiceError{Status: http.StatusBadGateway}
	}
	result.image, err = base64.StdEncoding.Strict().DecodeString(result.Data)
	if err != nil || len(result.image) != result.Bytes || imagewire.Detect(result.image) != format {
		return Result{}, &ServiceError{Status: http.StatusBadGateway}
	}
	return result, nil
}

func (p *Provider) imageFor(ctx context.Context, input []byte, operation Operation) ([]byte, error) {
	value, err := p.Transform(ctx, input, []Operation{operation})
	return value.image, err
}

func (p *Provider) Resize(ctx context.Context, input []byte, options bondimage.ResizeOptions) ([]byte, error) {
	return p.imageFor(ctx, input, ResizeOp(options))
}

func (p *Provider) Crop(ctx context.Context, input []byte, options bondimage.CropOptions) ([]byte, error) {
	return p.imageFor(ctx, input, CropOp(options))
}

func (p *Provider) Convert(ctx context.Context, input []byte, format bondimage.Format, quality int) ([]byte, error) {
	return p.imageFor(ctx, input, ConvertOp(format, quality))
}

func (p *Provider) Thumbnail(ctx context.Context, input []byte, size int) ([]byte, error) {
	return p.imageFor(ctx, input, ThumbnailOp(size))
}

func (p *Provider) Optimize(ctx context.Context, input []byte, options bondimage.OptimizeOptions) ([]byte, error) {
	return p.imageFor(ctx, input, OptimizeOp(options))
}

func (p *Provider) Rotate(ctx context.Context, input []byte, options bondimage.RotateOptions) ([]byte, error) {
	return p.imageFor(ctx, input, RotateOp(options))
}

func (p *Provider) Flip(ctx context.Context, input []byte) ([]byte, error) {
	return p.imageFor(ctx, input, FlipOp())
}

func (p *Provider) Flop(ctx context.Context, input []byte) ([]byte, error) {
	return p.imageFor(ctx, input, FlopOp())
}

func (*Provider) GetMetadata(context.Context, []byte) (bondimage.Metadata, error) {
	return bondimage.Metadata{}, &ServiceError{Status: http.StatusBadRequest, Key: "hostedServices.error.invalidInput",
		Hint: "Use Transform to read the resulting image's width, height, format, and byte count."}
}

func invalidInput() error {
	return &ServiceError{Status: http.StatusBadRequest, Key: "hostedServices.error.invalidInput"}
}

func refusalHint(status int) string {
	switch status {
	case http.StatusUnauthorized:
		return "Set MOLECULE_API_KEY to an active project API key with broker or broker:image scope."
	case http.StatusPaymentRequired:
		return "Enable usage billing on molecule.dev or configure a local image provider."
	case http.StatusRequestEntityTooLarge:
		return "Use images up to 8 MiB and pipelines of at most six operations."
	case http.StatusTooManyRequests:
		return "Slow down and retry after the indicated delay."
	case http.StatusServiceUnavailable:
		return "Retry after the indicated service pause."
	default:
		return ""
	}
}
