// Package uploadtest creates isolated object storage fixtures for Go tests.
package uploadtest

import (
	"context"
	"crypto/rand"
	"os"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	native "github.com/aws/aws-sdk-go-v2/service/s3"

	"github.com/molecule-dev/molecule/go/bonds/uploads/s3"
)

type MinIO struct {
	Storage *s3.Provider
	Client  *native.Client
	Bucket  string
	Prefix  string
}

var namespace = regexp.MustCompile(`^[a-z0-9-]{1,24}$`)

func OpenMinIO(t *testing.T, name string, maxBytes int64) MinIO {
	t.Helper()
	if !namespace.MatchString(name) {
		t.Fatal("MinIO test namespace is invalid")
	}
	endpoint := os.Getenv("DEPLOY_TARGET_S3_ENDPOINT")
	key, secret := os.Getenv("DEPLOY_TARGET_S3_ACCESS_KEY_ID"), os.Getenv("DEPLOY_TARGET_S3_SECRET_ACCESS_KEY")
	if endpoint == "" || key == "" || secret == "" {
		t.Skip("requires configured MinIO bindings")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 25*time.Second)
	defer cancel()
	region := os.Getenv("DEPLOY_TARGET_S3_REGION")
	if region == "" {
		region = "us-east-1"
	}
	bucket, prefix := "go-"+name+"-"+strings.ToLower(rand.Text()), "go-"+name+"/"
	client, err := s3.Client(ctx, s3.Config{Bucket: bucket, Prefix: prefix, Endpoint: endpoint, Region: region,
		PathStyle: true, AccessKeyID: key, SecretAccessKey: secret})
	if err != nil {
		t.Fatal("could not initialize isolated MinIO storage credentials")
	}
	if _, err := client.CreateBucket(ctx, &native.CreateBucketInput{Bucket: aws.String(bucket)}); err != nil {
		t.Fatal("could not create isolated MinIO storage")
	}
	t.Cleanup(func() {
		cleanup, stop := context.WithTimeout(context.Background(), 12*time.Second)
		defer stop()
		pages := native.NewListObjectsV2Paginator(client, &native.ListObjectsV2Input{Bucket: aws.String(bucket), Prefix: aws.String(prefix)})
		for pages.HasMorePages() {
			objects, err := pages.NextPage(cleanup)
			if err != nil {
				t.Error("could not enumerate isolated MinIO test objects")
				return
			}
			for _, object := range objects.Contents {
				if !strings.HasPrefix(aws.ToString(object.Key), prefix) {
					t.Error("test returned an object outside the isolated MinIO prefix")
					continue
				}
				if _, err := client.DeleteObject(cleanup, &native.DeleteObjectInput{Bucket: aws.String(bucket), Key: object.Key}); err != nil {
					t.Error("could not remove an isolated MinIO test object")
				}
			}
		}
		if _, err := client.DeleteBucket(cleanup, &native.DeleteBucketInput{Bucket: aws.String(bucket)}); err != nil {
			t.Error("could not remove the isolated MinIO test bucket")
		}
	})
	storage, err := s3.OpenClient(ctx, client, bucket, prefix, maxBytes)
	if err != nil {
		t.Fatal("could not open isolated MinIO upload storage")
	}
	t.Cleanup(func() { _ = storage.Close() })
	return MinIO{Storage: storage, Client: client, Bucket: bucket, Prefix: prefix}
}
