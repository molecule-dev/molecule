package encrypted_test

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/aws/aws-sdk-go-v2/aws"
	native "github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/molecule-dev/molecule/go/bonds/encryption/aes"
	"github.com/molecule-dev/molecule/go/bonds/uploads/encrypted"
	"github.com/molecule-dev/molecule/go/bonds/uploads/filesystem"
	"github.com/molecule-dev/molecule/go/core/encryption"
	"github.com/molecule-dev/molecule/go/core/uploads"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/uploadtest"
)

type scopedAbort struct {
	uploads.Provider
	aborted []string
}

func (s *scopedAbort) Abort(ctx context.Context, id string) error {
	s.aborted = append(s.aborted, id)
	return s.Provider.Delete(ctx, id)
}

func TestEncryptedUploadPreservesContextsAndRejectsTampering(t *testing.T) {
	root, stage := t.TempDir(), t.TempDir()
	inner, err := filesystem.Open(t.Context(), root, 1<<20)
	if err != nil {
		t.Fatal("could not open isolated filesystem upload directory")
	}
	t.Cleanup(func() { _ = inner.Close() })
	reg := new(bond.Registry)
	abortable := &scopedAbort{Provider: inner}
	provider, err := encrypted.New(encrypted.Config{Inner: abortable, Registry: reg, CiphertextTempDir: stage, MaxPlaintextBytes: 16384, ChunkBytes: 4096})
	if err != nil {
		t.Fatal(err)
	}
	input := uploads.Input{Field: "go-owner-ä", Filename: "go-contract.txt", MIMEType: "text/plain", Encoding: "utf8"}
	if _, err := provider.Upload(t.Context(), input); !errors.Is(err, encrypted.ErrEncryptionUnavailable) {
		t.Fatal("missing streaming encryption permitted a plaintext upload")
	}
	cipher, err := aes.New(aes.Config{Key: strings.Repeat("a5", 32)})
	if err != nil {
		t.Fatal(err)
	}
	if err := bond.Register[encryption.Provider](reg, encryption.Category, cipher); err != nil {
		t.Fatal(err)
	}
	plain := strings.Repeat("go-private-value ", 600)
	file, parsed, wire := exerciseEncrypted(t, provider, inner, input, plain)
	wrong := "go-different-owner"
	if _, err := provider.GetExpected(t.Context(), file.ID, &wrong); !errors.Is(err, encrypted.ErrContextMismatch) {
		t.Fatal("incorrect context should fail before reading encrypted storage")
	}
	for _, invalid := range []string{"enc1.", "enc1.%.go-invalid", "enc1.YQ\n.go-invalid"} {
		if _, err := provider.Get(t.Context(), invalid); !errors.Is(err, encrypted.ErrInvalidID) {
			t.Fatal("malformed encrypted ID was treated as a legacy plaintext file")
		}
		if err := provider.Abort(t.Context(), invalid); !errors.Is(err, encrypted.ErrInvalidID) {
			t.Fatal("aborting a malformed encrypted ID reached the inner provider")
		}
	}
	wire[60] ^= 1
	if err := os.WriteFile(filepath.Join(root, parsed.InnerID), wire, 0600); err != nil {
		t.Fatal(err)
	}
	read, err := provider.Get(t.Context(), file.ID)
	if err != nil {
		t.Fatal(err)
	}
	got, err := io.ReadAll(read)
	_ = read.Close()
	var streamErr *encryption.StreamError
	if !errors.As(err, &streamErr) || len(got) != 0 {
		t.Fatal("tampering did not fail before the first plaintext chunk")
	}
	if err := provider.Delete(t.Context(), file.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := inner.Get(t.Context(), parsed.InnerID); !errors.Is(err, uploads.ErrMissing) {
		t.Fatal("deleting an encrypted ID left the ciphertext behind")
	}
	legacy, err := inner.Upload(t.Context(), uploads.Input{Body: strings.NewReader("go-legacy-plain"), MIMEType: "text/plain"})
	if err != nil {
		t.Fatal(err)
	}
	read, err = provider.GetExpected(t.Context(), legacy.ID, &wrong)
	if err != nil {
		t.Fatal(err)
	}
	got, err = io.ReadAll(read)
	_ = read.Close()
	if err != nil || string(got) != "go-legacy-plain" {
		t.Fatal("the encrypted provider broke existing plaintext uploads")
	}
	if err := provider.Abort(t.Context(), legacy.ID); err != nil {
		t.Fatal(err)
	}
	if len(abortable.aborted) != 1 || abortable.aborted[0] != legacy.ID {
		t.Fatal("legacy abort did not delegate the original ID to the cleanup provider")
	}
	aborted, abortedID, _ := exerciseEncrypted(t, provider, inner, input, plain)
	if err := provider.Abort(t.Context(), aborted.ID); err != nil || len(abortable.aborted) != 2 || abortable.aborted[1] != abortedID.InnerID {
		t.Fatal("encrypted abort did not delegate only the decoded ciphertext ID")
	}
	for _, sample := range []struct {
		body string
		want error
	}{{strings.Repeat("x", 16385), uploads.ErrTooLarge}, {"<html><body>go-harmless-markup</body></html>", uploads.ErrActiveType}} {
		input.Body = strings.NewReader(sample.body)
		if file, err := provider.Upload(t.Context(), input); file.Uploaded || !errors.Is(err, sample.want) {
			t.Fatal("unsafe or excessive input was accepted before encryption")
		}
	}
	for _, dir := range []string{root, stage} {
		if entries, err := os.ReadDir(dir); err != nil || len(entries) != 0 {
			t.Fatal("upload or failed encryption left private staging files")
		}
	}
}

func TestEncryptedMinIOLive(t *testing.T) {
	fixture := uploadtest.OpenMinIO(t, "encrypted", 65536)
	ctx, inner := t.Context(), fixture.Storage
	cipher, err := aes.New(aes.Config{Key: strings.Repeat("d3", 32)})
	if err != nil {
		t.Fatal(err)
	}
	provider, err := encrypted.New(encrypted.Config{Inner: inner, Encryption: cipher, CiphertextTempDir: t.TempDir(), ChunkBytes: 4096})
	if err != nil {
		t.Fatal(err)
	}
	file, parsed, _ := exerciseEncrypted(t, provider, inner, uploads.Input{Field: "go-synthetic-catalog", Filename: "go-inventory.txt", MIMEType: "text/plain"}, strings.Repeat("go-verified-inventory ", 500))
	if !strings.HasPrefix(parsed.InnerID, fixture.Prefix) {
		t.Fatal("encrypted object escaped the isolated MinIO namespace")
	}
	object, err := fixture.Client.HeadObject(ctx, &native.HeadObjectInput{Bucket: aws.String(fixture.Bucket), Key: aws.String(parsed.InnerID)})
	if err != nil || aws.ToString(object.ContentType) != "application/octet-stream" {
		t.Fatal("MinIO stored ciphertext with incorrect publication metadata")
	}
	if err := provider.Delete(ctx, file.ID); err != nil {
		t.Fatal("MinIO encrypted delete did not complete")
	}
	if _, err := inner.Get(ctx, parsed.InnerID); !errors.Is(err, uploads.ErrMissing) {
		t.Fatal("MinIO retained ciphertext after the encrypted file was deleted")
	}
	aborted, abortedID, _ := exerciseEncrypted(t, provider, inner, uploads.Input{Field: "go-synthetic-catalog", Filename: "go-aborted.txt", MIMEType: "text/plain"}, strings.Repeat("go-aborted-inventory ", 500))
	if !strings.HasPrefix(abortedID.InnerID, fixture.Prefix) || provider.Abort(ctx, aborted.ID) != nil {
		t.Fatal("MinIO encrypted abort escaped the isolated object prefix or failed")
	}
	if _, err := inner.Get(ctx, abortedID.InnerID); !errors.Is(err, uploads.ErrMissing) {
		t.Fatal("MinIO retained ciphertext after the encrypted upload was aborted")
	}
}

func exerciseEncrypted(t *testing.T, provider *encrypted.Provider, inner uploads.Provider, input uploads.Input, plain string) (uploads.File, encrypted.ParsedID, []byte) {
	t.Helper()
	input.Body = strings.NewReader(plain)
	file, err := provider.Upload(t.Context(), input)
	parsed, identified := encrypted.ParseID(file.ID)
	if err != nil || !identified || parsed.Context != input.Field || file.MIMEType != input.MIMEType || file.Size <= int64(len(plain)) || !file.Uploaded || file.Location != "" {
		t.Fatalf("encrypted storage lost its wire ID or logical upload data: %v", err)
	}
	stored, err := inner.Get(t.Context(), parsed.InnerID)
	if err != nil {
		t.Fatal("underlying storage did not receive the ciphertext")
	}
	wire, err := io.ReadAll(stored)
	_ = stored.Close()
	if err != nil || bytes.Contains(wire, []byte(plain[:24])) || len(wire) != int(file.Size) {
		t.Fatal("underlying storage contained plaintext or mismatched ciphertext bytes")
	}
	read, err := provider.GetExpected(t.Context(), file.ID, &input.Field)
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := io.ReadAll(read)
	_ = read.Close()
	if err != nil || string(decoded) != plain {
		t.Fatal("authenticated read did not return the full original bytes")
	}
	return file, parsed, wire
}
