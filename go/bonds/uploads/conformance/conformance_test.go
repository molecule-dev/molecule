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

	lifecycle "github.com/molecule-dev/molecule/go/bonds/processlifecycle/nethttp"
	"github.com/molecule-dev/molecule/go/bonds/uploads/filesystem"
	"github.com/molecule-dev/molecule/go/bonds/uploads/s3"
	"github.com/molecule-dev/molecule/go/core/processlifecycle"
	"github.com/molecule-dev/molecule/go/core/uploads"
	"github.com/molecule-dev/molecule/go/internal/uuid"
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
	if err != nil || len(entries) != 1 || entries[0].Name() != ".gitignore" {
		t.Fatal("canceled or deleted filesystem upload left staging files")
	}
}

func TestFilesystemUploadPathAndRegularFiles(t *testing.T) {
	directory := filepath.Join(t.TempDir(), "go-root", "go-uploads")
	t.Setenv("FILE_UPLOAD_PATH", directory)
	provider, err := filesystem.OpenFromEnvironment(t.Context(), 1024)
	if err != nil {
		t.Fatal(err)
	}
	defer provider.Close()
	marker, err := os.ReadFile(filepath.Join(directory, ".gitignore"))
	if err != nil || string(marker) != "*\n" {
		t.Fatal("new upload directory does not ignore user bytes")
	}
	existing := t.TempDir()
	t.Setenv("FILE_UPLOAD_PATH", existing)
	file, err := provider.Upload(t.Context(), uploads.Input{
		Body: strings.NewReader("go-private-upload"), Filename: "../go-traversal.txt", MIMEType: "text/plain",
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(directory, file.ID)); err != nil {
		t.Fatal("open provider changed its root after an environment change")
	}
	other, err := filesystem.OpenFromEnvironment(t.Context(), 0)
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	if _, err := os.Stat(filepath.Join(existing, ".gitignore")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("opening an existing directory changed its Git configuration")
	}
	if _, err := other.Get(t.Context(), file.ID); !errors.Is(err, uploads.ErrMissing) {
		t.Fatal("another provider can read an unrelated upload")
	}
	linkID, directoryID := uuid.New(), uuid.New()
	if err = os.Symlink(file.ID, filepath.Join(directory, linkID)); err != nil {
		t.Fatal(err)
	}
	if err = os.Mkdir(filepath.Join(directory, directoryID), 0700); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{linkID, directoryID} {
		if _, err := provider.Get(t.Context(), id); !errors.Is(err, uploads.ErrMissing) {
			t.Fatal("non-regular entry was returned as an upload")
		}
		if exists, err := provider.Exists(t.Context(), id); err != nil || exists {
			t.Fatal("non-regular entry counted as an upload")
		}
		if err := provider.Delete(t.Context(), id); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Lstat(filepath.Join(directory, id)); err != nil {
			t.Fatal("delete touched a non-regular entry")
		}
	}
}

func TestUploadLifecycleReportsOptionalStorage(t *testing.T) {
	store, err := filesystem.Open(t.Context(), t.TempDir(), 0)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	bindings := processlifecycle.NewBindings(nil)
	remove, err := uploads.RegisterLifecycle(bindings, store)
	if err != nil {
		t.Fatal(err)
	}
	defer remove()
	manager, err := lifecycle.New(lifecycle.Config{ConsecutiveProbes: 1})
	if err != nil {
		t.Fatal(err)
	}
	if err := bindings.SetProvider(manager); err != nil {
		t.Fatal(err)
	}
	manager.MarkReady()
	if _, err = manager.RunWarmup(t.Context()); err != nil {
		t.Fatal(err)
	}
	if report := manager.IsReady(t.Context()); !report.Ready || len(report.Checks) != 1 || !report.Checks[0].OK || report.Checks[0].Critical {
		t.Fatal("live storage did not register a passing optional check")
	}
	if report, err := manager.RunShutdownHooks(t.Context(), "go-upload-test"); err != nil || len(report.Hooks) != 1 || !report.Hooks[0].OK {
		t.Fatal("upload storage did not close in lifecycle shutdown")
	}
	if err := store.Ping(t.Context()); err == nil {
		t.Fatal("storage survived its registered close hook")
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
	if err != nil || len(list.Contents) != 1 || !strings.HasPrefix(obj.ID, prefix) || aws.ToString(list.Contents[0].Key) != obj.ID {
		t.Fatal("upload did not land under the isolated go- prefix")
	}
	if legacyHead, err := p.HeadFile(ctx, strings.TrimPrefix(obj.ID, prefix)); err != nil || legacyHead.Bytes != obj.Size || legacyHead.ETag == "" || legacyHead.LastModified.IsZero() {
		t.Fatal("object metadata or compatibility with existing UUID-only keys was lost")
	}
	if _, err := p.HeadFile(ctx, "go-other/"+strings.TrimPrefix(obj.ID, prefix)); !errors.Is(err, uploads.ErrMissing) {
		t.Fatal("a key in an unrelated namespace was accepted")
	}
	protection, err := p.DescribeBucketProtection(ctx)
	if err != nil || protection.Versioning != "off" || protection.ObjectLock.Enabled {
		t.Fatalf("the ordinary test bucket reported incorrect protection (%T)", err)
	}
	settings.MaxBytes, settings.PartBytes = 6<<20, 5<<20
	multipart, err := s3.Open(ctx, settings)
	if err != nil {
		t.Fatalf("could not open multipart client (%T)", err)
	}
	defer multipart.Close()
	const start = "go-multipart-"
	expected := start + strings.Repeat("x", 5<<20)
	large, err := multipart.Upload(ctx, uploads.Input{Body: strings.NewReader(expected), MIMEType: "text/plain"})
	if err != nil || !strings.HasPrefix(large.ID, prefix) {
		t.Fatalf("multipart storage failed (%T)", err)
	}
	stream, err := multipart.Get(ctx, large.ID)
	if err != nil {
		t.Fatalf("multipart download failed (%T)", err)
	}
	data, err := io.ReadAll(stream)
	if err = errors.Join(err, stream.Close()); err != nil || string(data) != expected {
		t.Fatal("multipart storage changed object content")
	}
}

func TestS3UploadsAWSLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_AWS_S3_UPLOADS") != "1" || os.Getenv("AWS_S3_BUCKET") == "" || os.Getenv("AWS_ACCESS_KEY_ID") == "" || os.Getenv("AWS_SECRET_ACCESS_KEY") == "" {
		t.Skip("requires explicitly enabled AWS S3 upload bindings")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	settings := s3.ConfigFromEnvironment()
	settings.Prefix, settings.MaxBytes = "go-uploads-"+strings.ToLower(rand.Text())+"/", 1024
	provider, err := s3.Open(ctx, settings)
	if err != nil {
		t.Fatalf("live S3 bucket readiness failed (%T)", err)
	}
	defer provider.Close()
	const expected = "go-test-s3-provider"
	file, err := provider.Upload(ctx, uploads.Input{Body: strings.NewReader(expected), MIMEType: "text/plain"})
	if err != nil || !strings.HasPrefix(file.ID, settings.Prefix) {
		t.Fatalf("live S3 upload failed or escaped its namespace (%T)", err)
	}
	t.Cleanup(func() {
		cleanup, stop := context.WithTimeout(context.Background(), 10*time.Second)
		defer stop()
		if err := provider.Delete(cleanup, file.ID); err != nil {
			t.Errorf("isolated S3 test fixture cleanup failed (%T)", err)
		}
	})
	if head, err := provider.HeadFile(ctx, file.ID); err != nil || head.Bytes != int64(len(expected)) || head.ETag == "" {
		t.Fatal("live S3 object metadata was unavailable")
	}
	stream, err := provider.Get(ctx, file.ID)
	if err != nil {
		t.Fatalf("live S3 download failed (%T)", err)
	}
	data, err := io.ReadAll(stream)
	if err = errors.Join(err, stream.Close()); err != nil || string(data) != expected {
		t.Fatal("live S3 download changed uploaded bytes")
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
