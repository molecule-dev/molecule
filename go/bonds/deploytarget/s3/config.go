// Package s3 publishes static releases to a dedicated S3-compatible prefix.
package s3

import (
	"context"
	"errors"
	"net"
	"net/url"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	native "github.com/aws/aws-sdk-go-v2/service/s3"

	uploads "github.com/molecule-dev/molecule/go/bonds/uploads/s3"
	"github.com/molecule-dev/molecule/go/core/deploytarget"
)

type Client interface {
	PutObject(context.Context, *native.PutObjectInput, ...func(*native.Options)) (*native.PutObjectOutput, error)
	HeadObject(context.Context, *native.HeadObjectInput, ...func(*native.Options)) (*native.HeadObjectOutput, error)
	ListObjectsV2(context.Context, *native.ListObjectsV2Input, ...func(*native.Options)) (*native.ListObjectsV2Output, error)
	DeleteObjects(context.Context, *native.DeleteObjectsInput, ...func(*native.Options)) (*native.DeleteObjectsOutput, error)
}

type Config struct {
	Bucket, PublicBaseURL          string
	Endpoint, Region, Prefix, Name string
	AccessKeyID                    string `json:"-"`
	SecretAccessKey                string `json:"-"`
	SessionToken                   string `json:"-"`
	PathStyle                      bool
	Concurrency                    int
	// ConnectTimeout bounds the TCP and TLS handshake. SocketTimeout bounds I/O inactivity.
	ConnectTimeout, SocketTimeout time.Duration
	// Timeout optionally caps the total duration of an individual S3 operation.
	Timeout time.Duration
	Clock   func() time.Time `json:"-"`
	Client  Client           `json:"-"`
}

func (Config) String() string     { return "S3 deployment settings" }
func (c Config) GoString() string { return c.String() }

type Provider struct {
	client       Client
	bucket       string
	public       string
	prefix, name string
	concurrency  int
	timeout      time.Duration
	clock        func() time.Time
}

var _ deploytarget.Provider = (*Provider)(nil)

var idPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)

func New(ctx context.Context, cfg Config) (*Provider, error) {
	if cfg.Bucket == "" || strings.ContainsAny(cfg.Bucket, "\\/\x00\r\n") || !safeEndpoint(cfg.PublicBaseURL) ||
		cfg.Endpoint != "" && !safeEndpoint(cfg.Endpoint) || cfg.Timeout < 0 || cfg.ConnectTimeout < 0 ||
		cfg.SocketTimeout < 0 || cfg.Concurrency < 0 {
		return nil, errors.New("s3 deploy target: invalid bucket, endpoint, timeout, or concurrency")
	}
	if cfg.Prefix == "" {
		cfg.Prefix = "sites/"
	}
	prefix := strings.Trim(cfg.Prefix, "/")
	if problem := InvalidSitePath("/" + prefix); problem != nil {
		return nil, errors.New("s3 deploy target: invalid object prefix")
	}
	if cfg.Name == "" {
		cfg.Name = "s3"
	}
	if !idPattern.MatchString(cfg.Name) {
		return nil, errors.New("s3 deploy target: invalid name")
	}
	if cfg.Region == "" {
		cfg.Region = "auto"
	}
	if cfg.Concurrency == 0 {
		cfg.Concurrency = 16
	}
	if cfg.Clock == nil {
		cfg.Clock = time.Now
	}
	if cfg.Client == nil {
		var err error
		cfg.Client, err = uploads.Client(ctx, uploads.Config{Region: cfg.Region, Endpoint: cfg.Endpoint, PathStyle: cfg.PathStyle,
			AccessKeyID: cfg.AccessKeyID, SecretAccessKey: cfg.SecretAccessKey, SessionToken: cfg.SessionToken,
			ConnectTimeout: cfg.ConnectTimeout, SocketTimeout: cfg.SocketTimeout, MaxAttempts: 3})
		if err != nil {
			return nil, errors.New("s3 deploy target: could not initialize storage client")
		}
	} else if cfg.Timeout == 0 {
		cfg.Timeout = time.Minute
	}
	return &Provider{cfg.Client, cfg.Bucket, strings.TrimRight(cfg.PublicBaseURL, "/"), prefix + "/", cfg.Name, cfg.Concurrency, cfg.Timeout, cfg.Clock}, nil
}

func NewFromEnv(ctx context.Context) (*Provider, error) {
	return New(ctx, Config{
		Bucket: os.Getenv("DEPLOY_TARGET_S3_BUCKET"), PublicBaseURL: os.Getenv("DEPLOY_TARGET_S3_PUBLIC_URL"),
		Endpoint: os.Getenv("DEPLOY_TARGET_S3_ENDPOINT"), Region: os.Getenv("DEPLOY_TARGET_S3_REGION"),
		AccessKeyID: os.Getenv("DEPLOY_TARGET_S3_ACCESS_KEY_ID"), SecretAccessKey: os.Getenv("DEPLOY_TARGET_S3_SECRET_ACCESS_KEY"),
		PathStyle: os.Getenv("DEPLOY_TARGET_S3_FORCE_PATH_STYLE") == "true",
	})
}

func (p *Provider) Name() string              { return p.name }
func (p *Provider) Hosts() deploytarget.Hosts { return deploytarget.StaticFiles }

func safeEndpoint(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" || u.User != nil || u.Fragment != "" || u.RawQuery != "" || u.ForceQuery {
		return false
	}
	ip := net.ParseIP(u.Hostname())
	return u.Scheme == "https" || u.Scheme == "http" && (strings.EqualFold(u.Hostname(), "localhost") || ip != nil && ip.IsLoopback())
}

func checksum(cfg *native.Options) {
	cfg.RequestChecksumCalculation = aws.RequestChecksumCalculationWhenRequired
	cfg.ResponseChecksumValidation = aws.ResponseChecksumValidationWhenRequired
}
