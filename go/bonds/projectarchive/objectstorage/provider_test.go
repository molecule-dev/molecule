package objectstorage

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/uploads/filesystem"
	"github.com/molecule-dev/molecule/go/core/projectarchive"
	"github.com/molecule-dev/molecule/go/core/uploads"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/uploadtest"
)

func fixedTime() time.Time { return time.Date(2026, 12, 7, 19, 43, 25, 0, time.UTC) }

func fixtureInput() projectarchive.Input {
	mode := fs.FileMode(0775) | fs.ModeSetuid
	kind := "source"
	return projectarchive.Input{
		ProjectID: "go-archive", Metadata: map[string]string{"fixture": "literal \u2028 and \\u2028", "owner": "go-owner"},
		RequiredPaths: []string{"source/résumé.txt", "database/go-fixture.dump"},
		Parts: []projectarchive.Part{
			{Path: "source/résumé.txt", Content: []byte("go-line\n"), Mode: &mode, Kind: &kind, Meta: map[string]string{}},
			{Path: "database/go-fixture.dump", Content: []byte{0, 4, 255, 10}},
		},
	}
}

func filesystemStorage(t *testing.T) *filesystem.Provider {
	t.Helper()
	storage, err := filesystem.Open(t.Context(), t.TempDir(), 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = storage.Close() })
	return storage
}

func TestArchiveLifecycleAndDeterministicDigest(t *testing.T) {
	ctx := t.Context()
	registry := new(bond.Registry)
	provider, err := New(Config{Registry: registry, Now: fixedTime})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.Archive(ctx, fixtureInput()); !errors.Is(err, projectarchive.ErrNoProvider) {
		t.Fatal("archive did not reject a missing uploads bond")
	}
	if err := bond.Replace[uploads.Provider](registry, uploads.Category, filesystemStorage(t)); err != nil {
		t.Fatal(err)
	}
	input := fixtureInput()
	first, err := provider.ArchiveWithCleanup(ctx, input)
	if err != nil || !first.Verified || !first.Verification.Verified() || first.OrphanCleanup.Attempted {
		t.Fatalf("initial archive did not verify: %v, %+v", err, first.Verification)
	}
	input.Parts[0], input.Parts[1] = input.Parts[1], input.Parts[0]
	second, err := provider.Archive(ctx, input)
	if err != nil || !second.Verified || second.StorageID == first.StorageID || second.Manifest.Parts.SHA256 != first.Manifest.Parts.SHA256 {
		t.Fatal("archive identity or order-independent digest changed")
	}
	restored, err := provider.Restore(ctx, projectarchive.RestoreInput{ProjectID: "go-restored", StorageID: first.StorageID, ExpectedSHA256: first.Manifest.Parts.SHA256})
	if err != nil || restored.ProjectID != "go-restored" || restored.Manifest.ProjectID != input.ProjectID || len(restored.Parts) != 2 {
		t.Fatalf("archive restore failed: %v", err)
	}
	source := restored.Parts[1]
	if source.Path != "source/résumé.txt" || source.Mode == nil || *source.Mode != 0775 || source.Kind == nil || *source.Kind != "source" ||
		source.Meta == nil || !bytes.Equal(source.Content, []byte("go-line\n")) {
		t.Fatal("source metadata, permissions, and bytes did not round trip")
	}
	corruptDigest := fmt.Sprintf("%x", sha256.Sum256([]byte("go-different")))
	if _, err := provider.Restore(ctx, projectarchive.RestoreInput{ProjectID: "go-restored", StorageID: first.StorageID, ExpectedSHA256: corruptDigest}); !errors.Is(err, projectarchive.ErrArtifact) {
		t.Fatal("archive did not check the separately stored digest")
	}
	status, err := provider.Status(ctx, first.StorageID)
	if err != nil || status == nil || status.StorageID != first.StorageID || status.ArchivedAt != "2026-12-07T19:43:25.000Z" || status.Bytes != first.Bytes {
		t.Fatal("archive status did not report the validated artifact")
	}
	if err := provider.Remove(ctx, first.StorageID); err != nil {
		t.Fatal(err)
	}
	if status, err := provider.Status(ctx, first.StorageID); err != nil || status != nil {
		t.Fatal("deleted archive still has status")
	}
	if status, err := provider.Status(ctx, second.StorageID); err != nil || status == nil {
		t.Fatal("deleting one archive affected a second artifact")
	}
}

type changedReader struct {
	uploads.Provider
	refuseDelete bool
}

func (storage changedReader) Get(context.Context, string) (io.ReadCloser, error) {
	return io.NopCloser(strings.NewReader("go-storage-readback-fixture")), nil
}

func (storage changedReader) Delete(ctx context.Context, id string) error {
	if storage.refuseDelete {
		return errors.New("go-private-storage-diagnostic")
	}
	return storage.Provider.Delete(ctx, id)
}

func TestArchiveFailsClosedOnInvalidOrUnverifiedArtifacts(t *testing.T) {
	ctx := t.Context()
	storage := filesystemStorage(t)
	provider, err := New(Config{Uploads: storage, Now: fixedTime})
	if err != nil {
		t.Fatal(err)
	}
	for _, paths := range [][]string{
		{}, {"go-a", "go-a/x"}, {"Go-A", "go-a"}, {"go-é", "go-e\u0301"}, {"go-a/./go-b"}, {"go-a\\go-b"}, {"go-a//go-b"},
	} {
		input := projectarchive.Input{ProjectID: "go-archive"}
		for _, name := range paths {
			input.Parts = append(input.Parts, projectarchive.Part{Path: name})
		}
		if _, err := provider.Archive(ctx, input); !errors.Is(err, projectarchive.ErrInput) {
			t.Fatalf("inadmissible archive inputs were accepted: %v", err)
		}
	}
	missing := fixtureInput()
	missing.RequiredPaths = []string{"go-required"}
	if _, err := provider.Archive(ctx, missing); !errors.Is(err, projectarchive.ErrInput) {
		t.Fatal("missing required member was accepted")
	}
	small, err := New(Config{Uploads: storage, MaxUncompressedBytes: 600})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := small.Archive(ctx, fixtureInput()); !errors.Is(err, projectarchive.ErrTooLarge) {
		t.Fatal("archive ignored the decoded size budget")
	}
	for _, refuse := range []bool{false, true} {
		mutated, err := New(Config{Uploads: changedReader{Provider: storage, refuseDelete: refuse}, Now: fixedTime})
		if err != nil {
			t.Fatal(err)
		}
		result, err := mutated.ArchiveWithCleanup(ctx, fixtureInput())
		if err != nil || result.Verified || !result.Verification.Downloaded || result.Verification.ChecksumMatched ||
			!result.OrphanCleanup.Attempted || result.OrphanCleanup.Deleted == refuse {
			t.Fatalf("unexpected failed-verification cleanup %+v %v", result.OrphanCleanup, err)
		}
		if strings.Contains(result.OrphanCleanup.Error, "go-private-storage-diagnostic") {
			t.Fatal("cleanup leaked raw storage diagnostics")
		}
	}
	skipped, err := New(Config{Uploads: storage, SkipVerification: true, AllowEmpty: true, Now: fixedTime})
	if err != nil {
		t.Fatal(err)
	}
	result, err := skipped.ArchiveWithCleanup(ctx, projectarchive.Input{ProjectID: "go-empty"})
	if err != nil || result.Verified || result.OrphanCleanup.Attempted || result.Verification.Error == "" || result.StorageID == "" {
		t.Fatal("explicitly unverified archive was marked verified or deleted")
	}
	status, err := skipped.Status(ctx, result.StorageID)
	if err != nil || status == nil || status.Manifest.Parts.Count != 0 {
		t.Fatal("explicit empty archive could not be reopened")
	}
}

func TestArchiveManifestFieldSetAndTarBounds(t *testing.T) {
	partList, length, err := normalize(fixtureInput(), false, 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	data, manifest, err := encodeArtifact(fixtureInput(), partList, length, fixedTime(), 1<<20, 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	proof := projectarchive.Verification{}
	if _, err := inspectArtifact(data, 1<<20, 1024, &proof); !errors.Is(err, projectarchive.ErrTooLarge) {
		t.Fatal("archive parser did not bound decompression")
	}
	if _, err := inspectArtifact(data, 32, 1<<20, &proof); !errors.Is(err, projectarchive.ErrTooLarge) {
		t.Fatal("archive parser did not bound compressed input")
	}
	if _, err := inspectArtifact(data[:len(data)-4], 1<<20, 1<<20, &proof); !errors.Is(err, projectarchive.ErrArtifact) {
		t.Fatal("a truncated gzip checksum was accepted")
	}
	wire, err := json.Marshal(manifest)
	if err != nil {
		t.Fatal(err)
	}
	unexpected := append([]byte("{\"unrelated\":true,"), wire[1:]...)
	if _, err := parseManifest(unexpected); !errors.Is(err, projectarchive.ErrArtifact) {
		t.Fatal("manifest accepted an undeclared field")
	}
	duplicate := append([]byte("{\"formatVersion\":3,"), wire[1:]...)
	if _, err := parseManifest(duplicate); !errors.Is(err, projectarchive.ErrArtifact) {
		t.Fatal("manifest accepted a duplicate field")
	}
}

func TestObjectStorageProjectArchiveMinIOLive(t *testing.T) {
	isolated := uploadtest.OpenMinIO(t, "project-archive", 1<<20)
	provider, err := New(Config{Uploads: isolated.Storage, Now: fixedTime, MaxArtifactBytes: 1 << 20, MaxUncompressedBytes: 1 << 20})
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	result, err := provider.Archive(ctx, fixtureInput())
	if err != nil || !result.Verified {
		t.Fatalf("MinIO archive was not independently read back: %v", err)
	}
	restored, err := provider.Restore(ctx, projectarchive.RestoreInput{ProjectID: "go-recovery", StorageID: result.StorageID, ExpectedSHA256: result.Manifest.Parts.SHA256})
	if err != nil || len(restored.Parts) != 2 {
		t.Fatalf("live archive restore failed: %v", err)
	}
	if !bytes.Equal(restored.Parts[0].Content, []byte{0, 4, 255, 10}) {
		t.Fatal("MinIO restore changed archive bytes")
	}
	if err := provider.Remove(ctx, result.StorageID); err != nil {
		t.Fatal(err)
	}
	if status, err := provider.Status(ctx, result.StorageID); err != nil || status != nil {
		t.Fatal("archive was still present after removal")
	}
}
