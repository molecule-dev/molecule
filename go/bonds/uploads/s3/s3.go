// Package s3 stores Molecule uploads in S3-compatible object storage.
package s3

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"slices"
	"strings"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/aws/aws-sdk-go-v2/service/s3/types"
	"github.com/aws/smithy-go"

	"github.com/molecule-dev/molecule/go/bonds/uploads/internal/stream"
	"github.com/molecule-dev/molecule/go/core/uploads"
	"github.com/molecule-dev/molecule/go/internal/hostedwire"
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
	PartBytes       int64
	StorageClass    types.StorageClass
	Checksum        types.ChecksumAlgorithm
	ObjectLock      *ObjectLock
	ConnectTimeout  time.Duration
	SocketTimeout   time.Duration
	MaxAttempts     int
}

func (Config) String() string     { return "S3 upload settings" }
func (c Config) GoString() string { return c.String() }

// Provider binds uploads to one bucket and key prefix.
type Provider struct {
	client       *s3.Client
	transport    *http.Transport
	bucket       string
	prefix       string
	maxBytes     int64
	partBytes    int64
	storageClass types.StorageClass
	checksum     types.ChecksumAlgorithm
	lock         ObjectLock
}

var _ uploads.Provider = (*Provider)(nil)

// Client builds an AWS client using an explicit credential pair or the normal AWS chain.
func Client(ctx context.Context, settings Config) (*s3.Client, error) {
	client, _, err := configuredClient(ctx, settings)
	return client, err
}

func configuredClient(ctx context.Context, settings Config) (*s3.Client, *http.Transport, error) {
	var options []func(*config.LoadOptions) error
	if settings.Region != "" {
		options = append(options, config.WithRegion(settings.Region))
	}
	if settings.AccessKeyID != "" || settings.SecretAccessKey != "" {
		if settings.AccessKeyID == "" || settings.SecretAccessKey == "" {
			return nil, nil, errors.New("s3 uploads: both credential bindings are required")
		}
		options = append(options, config.WithCredentialsProvider(credentials.NewStaticCredentialsProvider(
			settings.AccessKeyID, settings.SecretAccessKey, settings.SessionToken,
		)))
	}
	if settings.Endpoint != "" {
		endpoint, err := hostedwire.BaseURL(settings.Endpoint)
		if err != nil {
			return nil, nil, errors.New("s3 uploads: invalid endpoint or HTTPS is required")
		}
		settings.Endpoint = endpoint
	}
	if settings.ConnectTimeout < 0 || settings.SocketTimeout < 0 || settings.MaxAttempts < 0 {
		return nil, nil, errors.New("s3 uploads: timeouts and attempts must be nonnegative")
	}
	if settings.ConnectTimeout == 0 {
		settings.ConnectTimeout = 10 * time.Second
	}
	if settings.SocketTimeout == 0 {
		settings.SocketTimeout = 60 * time.Second
	}
	dialer := &net.Dialer{Timeout: settings.ConnectTimeout, KeepAlive: 30 * time.Second}
	transport := &http.Transport{
		Proxy: http.ProxyFromEnvironment,
		DialContext: func(ctx context.Context, network, address string) (net.Conn, error) {
			conn, err := dialer.DialContext(ctx, network, address)
			if err != nil {
				return nil, err
			}
			return &idleConnection{Conn: conn, limit: settings.SocketTimeout}, nil
		},
		ForceAttemptHTTP2: true, MaxIdleConns: 100, IdleConnTimeout: 90 * time.Second,
		TLSHandshakeTimeout: settings.ConnectTimeout, ResponseHeaderTimeout: settings.SocketTimeout, ExpectContinueTimeout: time.Second,
	}
	options = append(options, config.WithHTTPClient(&http.Client{Transport: transport,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}))
	cfg, err := config.LoadDefaultConfig(ctx, options...)
	if err != nil {
		return nil, nil, errors.New("s3 uploads: AWS configuration is unavailable")
	}
	if cfg.Region == "" {
		cfg.Region = DefaultRegion
	}
	client := s3.NewFromConfig(cfg, func(native *s3.Options) {
		native.UsePathStyle = settings.PathStyle
		if settings.MaxAttempts > 0 {
			native.RetryMaxAttempts = settings.MaxAttempts
		}
		if settings.Checksum == "none" {
			native.RequestChecksumCalculation = aws.RequestChecksumCalculationWhenRequired
		}
		if settings.Endpoint != "" {
			native.BaseEndpoint = aws.String(settings.Endpoint)
		}
	})
	if endpoint := client.Options().BaseEndpoint; endpoint != nil {
		if _, err := hostedwire.BaseURL(*endpoint); err != nil {
			transport.CloseIdleConnections()
			return nil, nil, errors.New("s3 uploads: invalid configured endpoint or HTTPS is required")
		}
	}
	return client, transport, nil
}

// Set deadlines per socket operation so a progressing transfer can exceed the
// inactivity limit. The underlying connection still governs context deadlines.
type idleConnection struct {
	net.Conn
	limit time.Duration
}

func (c *idleConnection) Read(buffer []byte) (int, error) {
	if err := c.SetReadDeadline(time.Now().Add(c.limit)); err != nil {
		return 0, err
	}
	return c.Conn.Read(buffer)
}

func (c *idleConnection) Write(buffer []byte) (int, error) {
	if err := c.SetWriteDeadline(time.Now().Add(c.limit)); err != nil {
		return 0, err
	}
	return c.Conn.Write(buffer)
}

// Open constructs and probes the scoped provider.
func Open(ctx context.Context, settings Config) (*Provider, error) {
	client, transport, err := configuredClient(ctx, settings)
	if err != nil {
		return nil, err
	}
	provider, err := openClient(ctx, client, settings)
	if err != nil {
		transport.CloseIdleConnections()
		return nil, err
	}
	provider.transport = transport
	return provider, nil
}

// OpenClient creates an S3 upload provider over an injected SDK client.
func OpenClient(ctx context.Context, client *s3.Client, bucket, prefix string, maxBytes int64) (*Provider, error) {
	return openClient(ctx, client, Config{Bucket: bucket, Prefix: prefix, MaxBytes: maxBytes})
}

func openClient(ctx context.Context, client *s3.Client, settings Config) (*Provider, error) {
	const maxPrefix = 1024 - 36
	bucket, prefix, maxBytes := settings.Bucket, settings.Prefix, settings.MaxBytes
	if client == nil || bucket == "" || maxBytes < 0 || maxBytes > maxParts*maxPartBytes || len(prefix) > maxPrefix ||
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
	partBytes := settings.PartBytes
	if partBytes == 0 {
		partBytes = max(minPartBytes, (maxBytes+maxParts-1)/maxParts)
	}
	if partBytes < minPartBytes || partBytes > maxPartBytes || maxBytes > partBytes*maxParts {
		return nil, errors.New("s3 uploads: multipart size cannot accommodate the upload limit")
	}
	if settings.Checksum != "" && settings.Checksum != "none" && !slices.Contains(settings.Checksum.Values(), settings.Checksum) {
		return nil, errors.New("s3 uploads: invalid checksum algorithm")
	}
	var lock ObjectLock
	if settings.ObjectLock != nil {
		lock = *settings.ObjectLock
		if !lock.valid() || settings.Checksum == "none" {
			return nil, errors.New("s3 uploads: object lock requires a valid retention mode, duration and checksum")
		}
		if settings.Checksum == "" {
			settings.Checksum = types.ChecksumAlgorithmCrc32
		}
	}
	if settings.Checksum == "none" {
		settings.Checksum = ""
	}
	p := &Provider{client: client, bucket: bucket, prefix: prefix, maxBytes: maxBytes, partBytes: partBytes,
		storageClass: settings.StorageClass, checksum: settings.Checksum, lock: lock}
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
	id := p.prefix + uuid.New()
	err = p.put(ctx, id, staged, size, input.MIMEType)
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
	key, valid := p.key(id)
	if !valid {
		return nil, uploads.ErrMissing
	}
	out, err := p.client.GetObject(ctx, &s3.GetObjectInput{Bucket: aws.String(p.bucket), Key: aws.String(key)})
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
	key, valid := p.key(id)
	if !valid {
		return nil
	}
	_, err := p.client.DeleteObject(ctx, &s3.DeleteObjectInput{Bucket: aws.String(p.bucket), Key: aws.String(key)})
	return err
}

func (p *Provider) Exists(ctx context.Context, id string) (bool, error) {
	_, err := p.HeadFile(ctx, id)
	if errors.Is(err, uploads.ErrMissing) {
		return false, nil
	}
	return err == nil, err
}

func (p *Provider) key(id string) (string, bool) {
	if suffix, ok := strings.CutPrefix(id, p.prefix); ok && validation.IsUUID(suffix) {
		return id, true
	}
	// Existing Go deployments persisted only the UUID portion of their key.
	if p.prefix != "" && validation.IsUUID(id) {
		return p.prefix + id, true
	}
	return "", false
}

func (p *Provider) Ping(ctx context.Context) error {
	_, err := p.client.HeadBucket(ctx, &s3.HeadBucketInput{Bucket: aws.String(p.bucket)})
	return err
}

func (p *Provider) Close() error {
	if p.transport != nil {
		p.transport.CloseIdleConnections()
	}
	return nil
}
