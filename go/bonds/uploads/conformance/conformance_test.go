package conformance_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	native "github.com/aws/aws-sdk-go-v2/service/s3"

	"github.com/molecule-dev/molecule/go/bonds/uploads/filesystem"
	"github.com/molecule-dev/molecule/go/bonds/uploads/s3"
	"github.com/molecule-dev/molecule/go/core/uploads"
)

func TestFilesystemUploads(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "go-uploads")
	p, err := filesystem.Open(t.Context(), dir, 1024)
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	exercise(t, p)
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 0 {
		t.Fatal("canceled or deleted filesystem upload left staging files")
	}
}

func TestMinIOUploadsLive(t *testing.T) {
	endpoint := os.Getenv("DEPLOY_TARGET_S3_ENDPOINT")
	keyID := os.Getenv("DEPLOY_TARGET_S3_ACCESS_KEY_ID")
	secret := os.Getenv("DEPLOY_TARGET_S3_SECRET_ACCESS_KEY")
	if endpoint == "" || keyID == "" || secret == "" {
		t.Skip("set the MinIO endpoint and credential bindings for live upload verification")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 25*time.Second)
	defer cancel()
	region := os.Getenv("DEPLOY_TARGET_S3_REGION")
	if region == "" {
		region = "us-east-1"
	}
	bucket := "go-uploads-" + strings.ToLower(rand.Text())
	const prefix = "go-uploads/"
	settings := s3.Config{
		Bucket: bucket, Prefix: prefix, Endpoint: endpoint, Region: region,
		PathStyle: true, AccessKeyID: keyID, SecretAccessKey: secret, MaxBytes: 1024,
	}
	client, err := s3.Client(ctx, settings)
	if err != nil {
		t.Fatal("could not initialize MinIO test client")
	}
	if _, err = client.CreateBucket(ctx, &native.CreateBucketInput{Bucket: aws.String(bucket)}); err != nil {
		t.Fatalf("could not create isolated MinIO bucket (%T)", err)
	}
	defer func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		list, err := client.ListObjectsV2(cleanup, &native.ListObjectsV2Input{Bucket: aws.String(bucket), Prefix: aws.String(prefix)})
		if err != nil {
			t.Error("could not enumerate isolated uploaded fixtures")
			return
		}
		for _, object := range list.Contents {
			if !strings.HasPrefix(aws.ToString(object.Key), prefix) {
				t.Error("object fell outside test namespace")
				continue
			}
			if _, err = client.DeleteObject(cleanup, &native.DeleteObjectInput{Bucket: aws.String(bucket), Key: object.Key}); err != nil {
				t.Error("could not delete isolated object")
			}
		}
		if _, err = client.DeleteBucket(cleanup, &native.DeleteBucketInput{Bucket: aws.String(bucket)}); err != nil {
			t.Error("could not delete isolated bucket")
		}
	}()
	p, err := s3.OpenClient(ctx, client, bucket, prefix, settings.MaxBytes)
	if err != nil {
		t.Fatalf("could not probe isolated bucket (%T)", err)
	}
	defer p.Close()
	exercise(t, p)
	obj, err := p.Upload(ctx, uploads.Input{Body: strings.NewReader("go-s3-isolation"), MIMEType: "text/plain"})
	if err != nil {
		t.Fatalf("could not write fixture (%T)", err)
	}
	list, err := client.ListObjectsV2(ctx, &native.ListObjectsV2Input{Bucket: aws.String(bucket), Prefix: aws.String(prefix)})
	if err != nil || len(list.Contents) != 1 || aws.ToString(list.Contents[0].Key) != prefix+obj.ID {
		t.Fatal("upload did not land under the isolated go- prefix")
	}
}

func exercise(t *testing.T, p uploads.Provider) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	if err := p.Ping(ctx); err != nil {
		t.Fatalf("upload readiness failed (%T)", err)
	}
	if _, err := p.Upload(ctx, uploads.Input{Body: strings.NewReader("<note/>"), MIMEType: "Application/Atom+XML; charset=utf-8"}); !errors.Is(err, uploads.ErrActiveType) {
		t.Fatal("active XML declaration was accepted")
	}
	if _, err := p.Upload(ctx, uploads.Input{Body: strings.NewReader("<html>go-test</html>"), MIMEType: "application/octet-stream"}); !errors.Is(err, uploads.ErrActiveType) {
		t.Fatal("sniffed active type was accepted")
	}
	if _, err := p.Upload(ctx, uploads.Input{Body: strings.NewReader(strings.Repeat("x", 1025)), MIMEType: "text/plain"}); !errors.Is(err, uploads.ErrTooLarge) {
		t.Fatal("over-limit upload was accepted")
	}
	stopped, stop := context.WithCancel(ctx)
	stop()
	if _, err := p.Upload(stopped, uploads.Input{Body: strings.NewReader("unused"), MIMEType: "text/plain"}); !errors.Is(err, uploads.ErrAborted) {
		t.Fatal("cancellation was reported as storage success or an unrelated failure")
	}
	input := []byte("go-upload.\n")
	meta, err := p.Upload(ctx, uploads.Input{Body: bytes.NewReader(input), Field: "attachment", Filename: "go-note.txt", MIMEType: "text/plain", Encoding: "binary"})
	if err != nil || meta.ID == "" || meta.Size != int64(len(input)) || !meta.Uploaded || meta.Field != "attachment" || meta.Filename != "go-note.txt" {
		t.Fatalf("upload metadata changed (%T)", err)
	}
	body, err := p.Get(ctx, meta.ID)
	if err != nil {
		t.Fatalf("uploaded file could not be read (%T)", err)
	}
	data, err := io.ReadAll(body)
	closeErr := body.Close()
	if err != nil || closeErr != nil || !bytes.Equal(input, data) {
		t.Fatal("upload changed stored bytes")
	}
	if err = p.Delete(ctx, meta.ID); err != nil {
		t.Fatal("could not delete upload")
	}
	if err = p.Delete(ctx, meta.ID); err != nil {
		t.Fatal("repeat delete must be safe")
	}
	for _, id := range []string{meta.ID, "../go-unrelated"} {
		if _, err = p.Get(ctx, id); !errors.Is(err, uploads.ErrMissing) {
			t.Fatal("missing or malformed upload was not classified as missing")
		}
	}
}
