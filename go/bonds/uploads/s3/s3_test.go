package s3_test

import (
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go-v2/service/s3/types"

	"github.com/molecule-dev/molecule/go/bonds/uploads/s3"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/core/uploads"
)

func TestS3EnvironmentAliasesAndSecrets(t *testing.T) {
	t.Setenv("AWS_S3_BUCKET", "")
	t.Setenv("BUCKET_NAME", "go-fallback-bucket")
	t.Setenv("AWS_S3_ENDPOINT", "")
	t.Setenv("AWS_ENDPOINT_URL_S3", "https://go-s3.example.invalid")
	t.Setenv("AWS_S3_REGION", "")
	t.Setenv("AWS_REGION", "")
	t.Setenv("AWS_S3_FORCE_PATH_STYLE", "true")
	t.Setenv("AWS_S3_CONNECTION_TIMEOUT_MS", "1234")
	t.Setenv("AWS_S3_SOCKET_TIMEOUT_MS", "invalid")
	config := s3.ConfigFromEnvironment()
	if config.Bucket != "go-fallback-bucket" || config.Endpoint != "https://go-s3.example.invalid" || config.Region != s3.DefaultRegion ||
		!config.PathStyle || config.ConnectTimeout != 1234*time.Millisecond || config.SocketTimeout != time.Minute || config.MaxAttempts != 3 {
		t.Fatal("environment aliases or timeouts did not follow the S3 contract")
	}
	if err := secrets.New(nil).Register(s3.SecretDefinitions()...); err != nil || len(s3.SecretDefinitions()) != 6 {
		t.Fatal("S3 configuration reporting has invalid secret declarations")
	}
	config.Endpoint = "http://go-s3.example.invalid"
	if _, err := s3.Client(t.Context(), config); err == nil {
		t.Fatal("public cleartext S3 endpoint was accepted")
	}
}

func TestS3ProtectionAndMultipartRollback(t *testing.T) {
	var puts, starts, aborts atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.URL.Path, "/go-bucket") {
			t.Error("S3 fixture accessed an unrelated bucket")
		}
		w.Header().Set("Content-Type", "application/xml")
		query := r.URL.Query()
		switch {
		case r.Method == http.MethodHead:
			w.WriteHeader(http.StatusOK)
		case query.Has("versioning"):
			fmt.Fprint(w, `<VersioningConfiguration><Status>Enabled</Status></VersioningConfiguration>`)
		case query.Has("object-lock"):
			fmt.Fprint(w, `<ObjectLockConfiguration><ObjectLockEnabled>Enabled</ObjectLockEnabled><Rule><DefaultRetention><Mode>COMPLIANCE</Mode><Years>1</Years></DefaultRetention></Rule></ObjectLockConfiguration>`)
		case r.Method == http.MethodPost && query.Has("uploads"):
			starts.Add(1)
			if r.Header.Get("x-amz-object-lock-mode") != "GOVERNANCE" || r.Header.Get("x-amz-checksum-algorithm") != "CRC32" {
				t.Error("multipart creation lost retention or checksum")
			}
			fmt.Fprint(w, `<InitiateMultipartUploadResult><UploadId>go-upload</UploadId></InitiateMultipartUploadResult>`)
		case r.Method == http.MethodPut && query.Get("uploadId") == "go-upload":
			_, _ = io.Copy(io.Discard, r.Body)
			w.WriteHeader(http.StatusBadRequest)
			fmt.Fprint(w, `<Error><Code>InvalidRequest</Code></Error>`)
		case r.Method == http.MethodDelete && query.Get("uploadId") == "go-upload":
			aborts.Add(1)
			w.WriteHeader(http.StatusNoContent)
		case r.Method == http.MethodPut:
			puts.Add(1)
			body, err := io.ReadAll(r.Body)
			retention, dateErr := time.Parse(time.RFC3339, r.Header.Get("x-amz-object-lock-retain-until-date"))
			if err != nil || string(body) != "go-retained-data" || r.Header.Get("x-amz-object-lock-mode") != "GOVERNANCE" ||
				r.Header.Get("x-amz-sdk-checksum-algorithm") != "CRC32" || dateErr != nil || time.Until(retention) < 23*time.Hour {
				t.Error("object lock, checksum, or payload was lost during single PUT")
			}
			w.Header().Set("ETag", `"go-fixture"`)
		default:
			t.Error("unexpected S3 fixture operation")
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	t.Cleanup(server.Close)
	config := s3.Config{Bucket: "go-bucket", Prefix: "go-lock/", Region: "us-east-1", Endpoint: server.URL, PathStyle: true,
		AccessKeyID: "go-fixture-access", SecretAccessKey: "go-fixture-private", MaxBytes: 6 << 20,
		ObjectLock: &s3.ObjectLock{Mode: types.ObjectLockModeGovernance, RetainDays: 1}}
	provider, err := s3.Open(t.Context(), config)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = provider.Close() })
	protection, err := provider.DescribeBucketProtection(t.Context())
	if err != nil || protection.CheckedAt.IsZero() {
		t.Fatal("bucket protection was not read from the service")
	}
	if ok, reasons := s3.BucketProtectionMeets(protection, s3.ObjectLock{Mode: types.ObjectLockModeGovernance, RetainDays: 365}); !ok || len(reasons) != 0 {
		t.Fatal("compliance retention did not satisfy governance or resolve one year")
	}
	if ok, reasons := s3.BucketProtectionMeets(protection, s3.ObjectLock{Mode: types.ObjectLockModeCompliance, RetainDays: 366}); ok || len(reasons) != 1 {
		t.Fatal("protection accepted less retention than required")
	}
	input := uploads.Input{Body: strings.NewReader("go-retained-data"), MIMEType: "text/plain"}
	if file, err := provider.Upload(t.Context(), input); err != nil || !strings.HasPrefix(file.ID, config.Prefix) || puts.Load() != 1 {
		t.Fatal("single locked object was not uploaded")
	}
	input.Body = strings.NewReader(strings.Repeat("x", 5<<20+1))
	if _, err := provider.Upload(t.Context(), input); err == nil || starts.Load() != 1 || aborts.Load() != 1 {
		t.Fatal("an incomplete multipart upload was left open")
	}
	config.Checksum = "none"
	if _, err := s3.Open(t.Context(), config); err == nil {
		t.Fatal("lock was configured without a required checksum")
	}
}
