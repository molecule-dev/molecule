package flyio

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/aws/aws-sdk-go-v2/service/s3/types"
	"github.com/aws/smithy-go"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
)

// ObjectHead describes metadata returned by ObjectStore.Head.
type ObjectHead struct {
	SizeBytes    int64
	LastModified time.Time
}

// ObjectInfo describes one key returned by ObjectStore.List.
type ObjectInfo struct {
	Key          string
	SizeBytes    int64
	LastModified time.Time
}

// ObjectStore abstracts the S3-compatible object store used for Fly template snapshots
// and direct archive transfers.
type ObjectStore interface {
	Prefix() string
	Head(ctx context.Context, key string) (*ObjectHead, error)
	List(ctx context.Context, prefix string) ([]ObjectInfo, error)
	GetText(ctx context.Context, key string) (string, error)
	PutText(ctx context.Context, key, body, contentType string) error
	PutStream(ctx context.Context, key string, body io.Reader, contentLength int64, contentType string) error
	Remove(ctx context.Context, keys []string) error
	PresignPut(ctx context.Context, key string, expiry time.Duration, contentType string) (string, error)
	PresignGet(ctx context.Context, key string, expiry time.Duration) (string, error)
}

// S3ObjectStoreConfig configures an S3-compatible ObjectStore (AWS S3, Tigris, R2, MinIO).
type S3ObjectStoreConfig struct {
	Bucket          string
	Endpoint        string
	Region          string
	AccessKeyID     string
	SecretAccessKey string
	SessionToken    string
	Prefix          string
	ForcePathStyle  bool
	HTTPClient      *http.Client
}

type s3ObjectStore struct {
	client    *s3.Client
	presigner *s3.PresignClient
	bucket    string
	prefix    string
}

// NewS3ObjectStore constructs an ObjectStore backed by AWS SDK v2 S3.
func NewS3ObjectStore(cfg S3ObjectStoreConfig) (ObjectStore, error) {
	if strings.TrimSpace(cfg.Bucket) == "" || strings.TrimSpace(cfg.AccessKeyID) == "" || strings.TrimSpace(cfg.SecretAccessKey) == "" {
		return nil, codesandbox.ErrInput
	}
	region := strings.TrimSpace(cfg.Region)
	if region == "" {
		region = "auto"
	}
	awsCfg := aws.Config{
		Region: region,
		Credentials: credentials.NewStaticCredentialsProvider(
			cfg.AccessKeyID,
			cfg.SecretAccessKey,
			cfg.SessionToken,
		),
		// Match TS SDK: avoid adding extra x-amz-checksum-* query params to presigned PUTs
		// so in-Machine curl uploads work against Tigris/R2/S3 without computing checksums.
		RequestChecksumCalculation: aws.RequestChecksumCalculationWhenRequired,
		ResponseChecksumValidation: aws.ResponseChecksumValidationWhenRequired,
	}
	if cfg.HTTPClient != nil {
		awsCfg.HTTPClient = cfg.HTTPClient
	}
	client := s3.NewFromConfig(awsCfg, func(o *s3.Options) {
		if cfg.Endpoint != "" {
			o.BaseEndpoint = aws.String(cfg.Endpoint)
		}
		o.UsePathStyle = cfg.ForcePathStyle
	})
	prefix := strings.Trim(cfg.Prefix, "/")
	if prefix != "" {
		prefix += "/"
	}
	return &s3ObjectStore{
		client:    client,
		presigner: s3.NewPresignClient(client),
		bucket:    cfg.Bucket,
		prefix:    prefix,
	}, nil
}

func (s *s3ObjectStore) Prefix() string { return s.prefix }

func isS3NotFound(err error) bool {
	if err == nil {
		return false
	}
	var noSuchKey *types.NoSuchKey
	var notFound *types.NotFound
	if errors.As(err, &noSuchKey) || errors.As(err, &notFound) {
		return true
	}
	var apiErr smithy.APIError
	if errors.As(err, &apiErr) {
		code := apiErr.ErrorCode()
		return code == "NoSuchKey" || code == "NotFound" || code == "404"
	}
	return false
}

func (s *s3ObjectStore) Head(ctx context.Context, key string) (*ObjectHead, error) {
	out, err := s.client.HeadObject(ctx, &s3.HeadObjectInput{
		Bucket: aws.String(s.bucket),
		Key:    aws.String(key),
	})
	if isS3NotFound(err) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("%w: head %s: %v", codesandbox.ErrUpstream, key, err)
	}
	head := &ObjectHead{}
	if out.ContentLength != nil {
		head.SizeBytes = *out.ContentLength
	}
	if out.LastModified != nil {
		head.LastModified = out.LastModified.UTC()
	}
	return head, nil
}

func (s *s3ObjectStore) List(ctx context.Context, prefix string) ([]ObjectInfo, error) {
	var out []ObjectInfo
	var token *string
	for {
		resp, err := s.client.ListObjectsV2(ctx, &s3.ListObjectsV2Input{
			Bucket:            aws.String(s.bucket),
			Prefix:            aws.String(prefix),
			ContinuationToken: token,
		})
		if err != nil {
			return nil, fmt.Errorf("%w: list %s: %v", codesandbox.ErrUpstream, prefix, err)
		}
		for _, item := range resp.Contents {
			info := ObjectInfo{Key: aws.ToString(item.Key)}
			if item.Size != nil {
				info.SizeBytes = *item.Size
			}
			if item.LastModified != nil {
				info.LastModified = item.LastModified.UTC()
			}
			out = append(out, info)
		}
		if !aws.ToBool(resp.IsTruncated) || resp.NextContinuationToken == nil {
			return out, nil
		}
		token = resp.NextContinuationToken
	}
}

func (s *s3ObjectStore) GetText(ctx context.Context, key string) (string, error) {
	resp, err := s.client.GetObject(ctx, &s3.GetObjectInput{
		Bucket: aws.String(s.bucket),
		Key:    aws.String(key),
	})
	if isS3NotFound(err) {
		return "", codesandbox.ErrNotFound
	}
	if err != nil {
		return "", fmt.Errorf("%w: get %s: %v", codesandbox.ErrUpstream, key, err)
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return "", err
	}
	return string(data), nil
}

func (s *s3ObjectStore) PutText(ctx context.Context, key, body, contentType string) error {
	_, err := s.client.PutObject(ctx, &s3.PutObjectInput{
		Bucket:      aws.String(s.bucket),
		Key:         aws.String(key),
		Body:        bytes.NewReader([]byte(body)),
		ContentType: aws.String(contentType),
	})
	if err != nil {
		return fmt.Errorf("%w: put %s: %v", codesandbox.ErrUpstream, key, err)
	}
	return nil
}

func (s *s3ObjectStore) PutStream(ctx context.Context, key string, body io.Reader, contentLength int64, contentType string) error {
	input := &s3.PutObjectInput{
		Bucket:      aws.String(s.bucket),
		Key:         aws.String(key),
		Body:        body,
		ContentType: aws.String(contentType),
	}
	if contentLength >= 0 {
		input.ContentLength = aws.Int64(contentLength)
	}
	if _, err := s.client.PutObject(ctx, input); err != nil {
		return fmt.Errorf("%w: put stream %s: %v", codesandbox.ErrUpstream, key, err)
	}
	return nil
}

func (s *s3ObjectStore) Remove(ctx context.Context, keys []string) error {
	if len(keys) == 0 {
		return nil
	}
	// S3 DeleteObjects accepts at most 1000 keys per request.
	for i := 0; i < len(keys); i += 1000 {
		batch := keys[i:min(len(keys), i+1000)]
		objects := make([]types.ObjectIdentifier, 0, len(batch))
		for _, k := range batch {
			if k != "" {
				objects = append(objects, types.ObjectIdentifier{Key: aws.String(k)})
			}
		}
		if len(objects) == 0 {
			continue
		}
		if _, err := s.client.DeleteObjects(ctx, &s3.DeleteObjectsInput{
			Bucket: aws.String(s.bucket),
			Delete: &types.Delete{Objects: objects, Quiet: aws.Bool(true)},
		}); err != nil {
			return fmt.Errorf("%w: delete objects: %v", codesandbox.ErrUpstream, err)
		}
	}
	return nil
}

func (s *s3ObjectStore) PresignPut(ctx context.Context, key string, expiry time.Duration, contentType string) (string, error) {
	input := &s3.PutObjectInput{
		Bucket: aws.String(s.bucket),
		Key:    aws.String(key),
	}
	if contentType != "" {
		input.ContentType = aws.String(contentType)
	}
	req, err := s.presigner.PresignPutObject(ctx, input, s3.WithPresignExpires(expiry))
	if err != nil {
		return "", fmt.Errorf("%w: presign put %s: %v", codesandbox.ErrUpstream, key, err)
	}
	return req.URL, nil
}

func (s *s3ObjectStore) PresignGet(ctx context.Context, key string, expiry time.Duration) (string, error) {
	req, err := s.presigner.PresignGetObject(ctx, &s3.GetObjectInput{
		Bucket: aws.String(s.bucket),
		Key:    aws.String(key),
	}, s3.WithPresignExpires(expiry))
	if err != nil {
		return "", fmt.Errorf("%w: presign get %s: %v", codesandbox.ErrUpstream, key, err)
	}
	return req.URL, nil
}
