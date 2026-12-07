// Package textract recognizes printed text through AWS Textract's synchronous API.
package textract

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"strings"

	"github.com/aws/aws-sdk-go-v2/aws"
	awsconfig "github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/service/textract"
	"github.com/aws/aws-sdk-go-v2/service/textract/types"
	smithyhttp "github.com/aws/smithy-go/transport/http"

	"github.com/molecule-dev/molecule/go/core/ocr"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

const MaxBytes = 5 << 20

type Config struct {
	Region, Endpoint string
	Credentials      aws.CredentialsProvider
}

type Provider struct{ client *textract.Client }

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
	return "us-east-1"
}

func Open(ctx context.Context, config Config) (*Provider, error) {
	if config.Endpoint == "" {
		config.Endpoint = os.Getenv("AWS_TEXTRACT_ENDPOINT")
	}
	if config.Endpoint != "" {
		if _, err := vendorwire.New(config.Endpoint, 0, nil); err != nil {
			return nil, ocr.ErrProvider
		}
	}
	native := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	options := []func(*awsconfig.LoadOptions) error{awsconfig.WithRegion(Region(config)), awsconfig.WithHTTPClient(native)}
	if config.Credentials != nil {
		options = append(options, awsconfig.WithCredentialsProvider(config.Credentials))
	}
	settings, err := awsconfig.LoadDefaultConfig(ctx, options...)
	if err != nil {
		return nil, ocr.ErrProvider
	}
	client := textract.NewFromConfig(settings, func(o *textract.Options) {
		if config.Endpoint != "" {
			o.BaseEndpoint = aws.String(config.Endpoint)
		}
	})
	return &Provider{client}, nil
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
	response, err := p.client.DetectDocumentText(ctx, &textract.DetectDocumentTextInput{Document: &types.Document{Bytes: input.Data}})
	if err != nil {
		if ctx.Err() != nil {
			return ocr.Result{}, ctx.Err()
		}
		var failed *smithyhttp.ResponseError
		if errors.As(err, &failed) {
			return ocr.Result{}, &Failure{Status: failed.HTTPStatusCode()}
		}
		return ocr.Result{}, ocr.ErrFailed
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
