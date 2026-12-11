package s3

import (
	"context"
	"os"
	"strconv"
	"time"

	"github.com/molecule-dev/molecule/go/core/secrets"
)

const DefaultRegion = "us-east-1"

// ConfigFromEnvironment snapshots S3-compatible settings, leaving credential
// resolution to the AWS SDK's environment, profile and role chain.
func ConfigFromEnvironment() Config {
	bucket := os.Getenv("AWS_S3_BUCKET")
	if bucket == "" {
		bucket = os.Getenv("BUCKET_NAME")
	}
	endpoint := os.Getenv("AWS_S3_ENDPOINT")
	if endpoint == "" {
		endpoint = os.Getenv("AWS_ENDPOINT_URL_S3")
	}
	region := os.Getenv("AWS_S3_REGION")
	if region == "" {
		region = os.Getenv("AWS_REGION")
	}
	if region == "" {
		region = DefaultRegion
	}
	return Config{Bucket: bucket, Endpoint: endpoint, Region: region,
		PathStyle: os.Getenv("AWS_S3_FORCE_PATH_STYLE") == "true", MaxAttempts: 3,
		ConnectTimeout: durationEnv("AWS_S3_CONNECTION_TIMEOUT_MS", 10*time.Second),
		SocketTimeout:  durationEnv("AWS_S3_SOCKET_TIMEOUT_MS", 60*time.Second)}
}

func durationEnv(name string, fallback time.Duration) time.Duration {
	value, err := strconv.ParseUint(os.Getenv(name), 10, 32)
	if err != nil || value == 0 {
		return fallback
	}
	return time.Duration(value) * time.Millisecond
}

func OpenFromEnvironment(ctx context.Context) (*Provider, error) {
	return Open(ctx, ConfigFromEnvironment())
}

// SecretDefinitions declares the names used in configuration reports.
func SecretDefinitions() []secrets.Definition {
	optional, region := false, DefaultRegion
	const console = "https://console.aws.amazon.com/iam/"
	return []secrets.Definition{
		{Key: "AWS_ACCESS_KEY_ID", Description: "AWS credential access key ID", HelpURL: console},
		{Key: "AWS_SECRET_ACCESS_KEY", Description: "AWS credential secret access key", HelpURL: console},
		{Key: "AWS_S3_BUCKET", Description: "Private S3 bucket for uploaded files", Example: "my-app-uploads"},
		{Key: "AWS_S3_REGION", Description: "Bucket region", Required: &optional, Default: &region},
		{Key: "AWS_S3_ENDPOINT", Description: "Endpoint override for an S3-compatible store", Required: &optional},
		{Key: "AWS_S3_FORCE_PATH_STYLE", Description: "Use path-style bucket addressing", Required: &optional},
	}
}
