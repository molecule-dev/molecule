// Package s3 stores Molecule uploads in S3-compatible object storage.
package s3

import (
	"context"
	"errors"
	"io"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/aws/smithy-go"

	"github.com/molecule-dev/molecule/go/bonds/uploads/internal/stream"
	"github.com/molecule-dev/molecule/go/core/uploads"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

// Config supplies the bucket, namespace, and optional S3-compatible endpoint.
type Config struct {
	Bucket          string
	Prefix          string
	Region          string
	Endpoint        string
	PathStyle       bool
	AccessKeyID     string
	SecretAccessKey string
	SessionToken    string
	MaxBytes        int64
}

// Provider binds uploads to one bucket and key prefix.
type Provider struct {
	client   *s3.Client
	bucket   string
	prefix   string
	maxBytes int64
}

var _ uploads.Provider = (*Provider)(nil)

// Client builds an AWS client using an explicit credential pair or the normal AWS chain.
func Client(ctx context.Context, settings Config) (*s3.Client, error) {
	var options []func(*config.LoadOptions) error
	if settings.Region != "" {
		options = append(options, config.WithRegion(settings.Region))
	}
	if settings.AccessKeyID != "" || settings.SecretAccessKey != "" {
		if settings.AccessKeyID == "" || settings.SecretAccessKey == "" {
			return nil, errors.New("s3 uploads: both credential bindings are required")
		}
		options = append(options, config.WithCredentialsProvider(credentials.NewStaticCredentialsProvider(
			settings.AccessKeyID, settings.SecretAccessKey, settings.SessionToken,
		)))
	}
	if settings.Endpoint != "" {
		endpoint, err := url.Parse(settings.Endpoint)
		if err != nil || endpoint.User != nil || endpoint.Hostname() == "" || (endpoint.Scheme != "https" && endpoint.Scheme != "http") {
			return nil, errors.New("s3 uploads: invalid endpoint")
		}
	}
	cfg, err := config.LoadDefaultConfig(ctx, options...)
	if err != nil || cfg.Region == "" {
		return nil, errors.New("s3 uploads: AWS configuration or region is unavailable")
	}
	return s3.NewFromConfig(cfg, func(native *s3.Options) {
		native.UsePathStyle = settings.PathStyle
		if settings.Endpoint != "" {
			native.BaseEndpoint = aws.String(settings.Endpoint)
		}
	}), nil
}

// Open constructs and probes the scoped provider.
func Open(ctx context.Context, settings Config) (*Provider, error) {
	client, err := Client(ctx, settings)
	if err != nil {
		return nil, err
	}
	return OpenClient(ctx, client, settings.Bucket, settings.Prefix, settings.MaxBytes)
}

// OpenClient creates an S3 upload provider over an injected SDK client.
func OpenClient(ctx context.Context, client *s3.Client, bucket, prefix string, maxBytes int64) (*Provider, error) {
	if client == nil || bucket == "" || maxBytes < 0 || maxBytes >= 1<<50 ||
		strings.HasPrefix(prefix, "/") || strings.ContainsAny(prefix, "\x00\r\n\\") {
		return nil, errors.New("s3 uploads: invalid storage configuration")
	}
	for component := range strings.SplitSeq(prefix, "/") {
		if component == "." || component == ".." {
			return nil, errors.New("s3 uploads: prefix cannot contain relative path segments")
		}
	}
	if maxBytes == 0 {
		maxBytes = stream.DefaultMaxBytes
	}
	p := &Provider{client: client, bucket: bucket, prefix: prefix, maxBytes: maxBytes}
	if err := p.Ping(ctx); err != nil {
		return nil, err
	}
	return p, nil
}

// Upload stages the bounded input locally before issuing an atomic S3 PutObject.
func (p *Provider) Upload(ctx context.Context, input uploads.Input) (file uploads.File, err error) {
	staged, err := os.CreateTemp("", "molecule-upload-*")
	if err != nil {
		return file, err
	}
	defer func() {
		err = errors.Join(err, staged.Close(), os.Remove(staged.Name()))
	}()
	size, err := stream.Copy(ctx, staged, input, p.maxBytes)
	if err != nil {
		return file, err
	}
	if _, err = staged.Seek(0, io.SeekStart); err != nil {
		return file, err
	}
	id := uuid.New()
	key := p.prefix + id
	_, err = p.client.PutObject(ctx, &s3.PutObjectInput{
		Bucket: aws.String(p.bucket), Key: aws.String(key), Body: staged, ContentLength: aws.Int64(size),
		ContentType: aws.String(input.MIMEType), ContentDisposition: aws.String("attachment"),
	})
	if ctx.Err() != nil {
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		defer cancel()
		deleteErr := p.Delete(cleanup, id)
		return file, errors.Join(uploads.ErrAborted, ctx.Err(), deleteErr)
	}
	if err != nil {
		return file, err
	}
	return stream.File(id, input, size), nil
}

func (p *Provider) Get(ctx context.Context, id string) (io.ReadCloser, error) {
	if !validation.IsUUID(id) {
		return nil, uploads.ErrMissing
	}
	out, err := p.client.GetObject(ctx, &s3.GetObjectInput{Bucket: aws.String(p.bucket), Key: aws.String(p.prefix + id)})
	if err != nil {
		var service smithy.APIError
		if errors.As(err, &service) && service.ErrorCode() == "NoSuchKey" {
			return nil, uploads.ErrMissing
		}
		return nil, err
	}
	return out.Body, nil
}

func (p *Provider) Delete(ctx context.Context, id string) error {
	if !validation.IsUUID(id) {
		return nil
	}
	_, err := p.client.DeleteObject(ctx, &s3.DeleteObjectInput{Bucket: aws.String(p.bucket), Key: aws.String(p.prefix + id)})
	return err
}

func (p *Provider) Exists(ctx context.Context, id string) (bool, error) {
	if err := ctx.Err(); err != nil {
		return false, err
	}
	if !validation.IsUUID(id) {
		return false, nil
	}
	_, err := p.client.HeadObject(ctx, &s3.HeadObjectInput{Bucket: aws.String(p.bucket), Key: aws.String(p.prefix + id)})
	var service smithy.APIError
	if errors.As(err, &service) {
		switch service.ErrorCode() {
		case "NotFound", "NoSuchKey", "404":
			return false, nil
		}
	}
	return err == nil, err
}

func (p *Provider) Ping(ctx context.Context) error {
	_, err := p.client.HeadBucket(ctx, &s3.HeadBucketInput{Bucket: aws.String(p.bucket)})
	return err
}

func (p *Provider) Close() error { return nil }
