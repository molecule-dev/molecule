// Package textract recognizes printed text through AWS Textract's synchronous API.
package textract

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"strings"
	"sync"

	"github.com/aws/aws-sdk-go-v2/aws"
	awsconfig "github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/service/textract"
	"github.com/aws/aws-sdk-go-v2/service/textract/types"
	smithyhttp "github.com/aws/smithy-go/transport/http"

	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/logger"
	"github.com/molecule-dev/molecule/go/core/ocr"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

const MaxBytes = 5 << 20
const defaultRegion = "us-east-1"

type Config struct {
	Region, Endpoint string
	Credentials      aws.CredentialsProvider
	Registry         *bond.Registry
}

type Provider struct {
	config Config
	mu     sync.Mutex
	client *textract.Client
}

var _ ocr.Provider = (*Provider)(nil)

type Failure struct{ Status int }

func (e *Failure) Error() string {
	return fmt.Sprintf("Textract recognition failed (HTTP %d)", e.Status)
}
func (*Failure) Unwrap() error { return ocr.ErrFailed }

func Region(config Config) string {
	for _, region := range []string{config.Region, os.Getenv("AWS_TEXTRACT_REGION"), os.Getenv("AWS_REGION")} {
		if region != "" {
			return region
		}
	}
	return defaultRegion
}

// SecretDefinitions lists the settings consumed by the standard AWS chain.
func SecretDefinitions() []secrets.Definition {
	required, optional, region := true, false, defaultRegion
	return []secrets.Definition{
		{Key: "AWS_ACCESS_KEY_ID", Required: &required,
			Description: "AWS access key ID — Create an IAM user with the needed policy (SES/S3/SQS) and create an access key under Security credentials.",
			HelpURL:     "https://console.aws.amazon.com/iam/", Example: "AKIA..."},
		{Key: "AWS_SECRET_ACCESS_KEY", Required: &required,
			Description: "AWS secret access key — Shown once when creating the IAM access key — store it immediately.",
			HelpURL:     "https://console.aws.amazon.com/iam/"},
		{Key: "AWS_TEXTRACT_REGION", Required: &optional, Default: &region, Example: defaultRegion,
			Description: "AWS Textract region — The AWS region to call Textract in (Textract is not in every region)."},
	}
}

// Open validates configuration without freezing the AWS environment. Resolve
// the default credentials and region on the first valid recognition request.
func Open(ctx context.Context, config Config) (*Provider, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if _, err := endpoint(config); err != nil {
		return nil, err
	}
	return &Provider{config: config}, nil
}

func endpoint(config Config) (string, error) {
	target := config.Endpoint
	if target == "" {
		target = os.Getenv("AWS_TEXTRACT_ENDPOINT")
	}
	if target != "" {
		if _, err := vendorwire.New(target, 0, nil); err != nil {
			return "", ocr.ErrProvider
		}
	}
	return target, nil
}

func (p *Provider) clientFor(ctx context.Context) (*textract.Client, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if p.client != nil {
		return p.client, nil
	}
	target, err := endpoint(p.config)
	if err != nil {
		return nil, err
	}
	native := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	options := []func(*awsconfig.LoadOptions) error{awsconfig.WithRegion(Region(p.config)), awsconfig.WithHTTPClient(native)}
	if p.config.Credentials != nil {
		options = append(options, awsconfig.WithCredentialsProvider(p.config.Credentials))
	}
	settings, err := awsconfig.LoadDefaultConfig(ctx, options...)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, ocr.ErrProvider
	}
	p.client = textract.NewFromConfig(settings, func(o *textract.Options) {
		if target != "" {
			o.BaseEndpoint = aws.String(target)
		}
	})
	return p.client, nil
}

func (*Provider) Name() string { return "textract" }

func (p *Provider) Recognize(ctx context.Context, input ocr.Input, _ ocr.Options) (ocr.Result, error) {
	if len(input.Data) == 0 || len(input.Data) > MaxBytes {
		return ocr.Result{}, ocr.ErrInput
	}
	mime := input.MIMEType
	if mime == "image/jpg" {
		mime = "image/jpeg"
	}
	if (mime != "image/png" && mime != "image/jpeg") || http.DetectContentType(input.Data) != mime {
		return ocr.Result{}, ocr.ErrInput
	}
	client, err := p.clientFor(ctx)
	if err != nil {
		return ocr.Result{}, err
	}
	response, err := client.DetectDocumentText(ctx, &textract.DetectDocumentTextInput{Document: &types.Document{Bytes: input.Data}})
	if err != nil {
		if ctx.Err() != nil {
			return ocr.Result{}, ctx.Err()
		}
		safe := ocr.ErrFailed
		var failed *smithyhttp.ResponseError
		if errors.As(err, &failed) {
			safe = &Failure{Status: failed.HTTPStatusCode()}
		}
		analytics.TrackBondFailure(ctx, p.config.Registry, analytics.BondFailure{
			Bond: "ocr-textract", Operation: "recognize", Cause: safe, Message: safe.Error(),
		})
		if sink, ok := bond.Get[logger.Logger](p.config.Registry, logger.Category); ok {
			sink.Log(ctx, logger.Error, "Textract recognize error", logger.Field{Key: "error", Value: safe.Error()})
		}
		return ocr.Result{}, safe
	}
	return result(response.Blocks), nil
}

func result(blocks []types.Block) ocr.Result {
	var text strings.Builder
	var sum float64
	var count, lines int
	for _, block := range blocks {
		if block.BlockType != types.BlockTypeLine {
			continue
		}
		if lines > 0 {
			text.WriteByte('\n')
		}
		lines++
		text.WriteString(aws.ToString(block.Text))
		if value := block.Confidence; value != nil && *value >= 0 && *value <= 100 {
			sum += float64(*value)
			count++
		}
	}
	var confidence *float64
	if count > 0 {
		scored := sum / float64(count) / 100
		confidence = &scored
	}
	return ocr.SinglePage(text.String(), confidence)
}
