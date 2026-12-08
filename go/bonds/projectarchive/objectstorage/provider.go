// Package objectstorage stores versioned project archives through an uploads bond.
package objectstorage

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"io"
	"regexp"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/projectarchive"
	"github.com/molecule-dev/molecule/go/core/uploads"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const DefaultMaxArtifactBytes = 512 << 20
const DefaultMaxUncompressedBytes = 2 << 30

var ErrStorage = errors.New("project archive: storage operation failed")
var filenameProject = regexp.MustCompile("^[A-Za-z0-9][A-Za-z0-9._-]{0,191}$")

type Config struct {
	Uploads              uploads.Provider
	Registry             *bond.Registry
	AllowEmpty           bool
	SkipVerification     bool
	MaxArtifactBytes     int64
	MaxUncompressedBytes int64
	Now                  func() time.Time
}

type Provider struct{ config Config }

type OrphanCleanup struct {
	Attempted bool   `json:"attempted"`
	Deleted   bool   `json:"deleted"`
	Error     string `json:"error,omitempty"`
}

type ArchiveResult struct {
	projectarchive.Result
	OrphanCleanup OrphanCleanup `json:"orphanCleanup"`
}

var _ projectarchive.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	if config.MaxArtifactBytes == 0 {
		config.MaxArtifactBytes = DefaultMaxArtifactBytes
	}
	if config.MaxUncompressedBytes == 0 {
		config.MaxUncompressedBytes = DefaultMaxUncompressedBytes
	}
	if config.MaxArtifactBytes < 0 || config.MaxArtifactBytes > 4<<30 ||
		config.MaxUncompressedBytes < 0 || config.MaxUncompressedBytes > 8<<30 {
		return nil, projectarchive.ErrInput
	}
	if config.Now == nil {
		config.Now = time.Now
	}
	return &Provider{config: config}, nil
}

func (p *Provider) storage() (uploads.Provider, error) {
	if p.config.Uploads != nil {
		return p.config.Uploads, nil
	}
	if p.config.Registry != nil {
		if provider, ok := bond.Get[uploads.Provider](p.config.Registry, uploads.Category); ok {
			return provider, nil
		}
	}
	return nil, projectarchive.ErrNoProvider
}

func (p *Provider) Archive(ctx context.Context, input projectarchive.Input) (projectarchive.Result, error) {
	result, err := p.ArchiveWithCleanup(ctx, input)
	return result.Result, err
}

func (p *Provider) ArchiveWithCleanup(ctx context.Context, input projectarchive.Input) (ArchiveResult, error) {
	storage, err := p.storage()
	if err != nil {
		return ArchiveResult{}, err
	}
	parts, size, err := normalize(input, p.config.AllowEmpty, p.config.MaxUncompressedBytes)
	if err != nil {
		return ArchiveResult{}, err
	}
	artifact, manifest, err := encodeArtifact(input, parts, size, p.config.Now(), p.config.MaxArtifactBytes, p.config.MaxUncompressedBytes)
	if err != nil {
		return ArchiveResult{}, err
	}
	if ctx.Err() != nil {
		return ArchiveResult{}, ctx.Err()
	}
	name := "project-archive.tar.gz"
	if filenameProject.MatchString(input.ProjectID) {
		name = input.ProjectID + ".tar.gz"
	}
	stored, err := storage.Upload(ctx, uploads.Input{
		Body: bytes.NewReader(artifact), Filename: name, Field: "archive", Encoding: "binary", MIMEType: "application/gzip",
	})
	if err != nil || !validID(stored.ID) {
		if ctx.Err() != nil {
			return ArchiveResult{}, ctx.Err()
		}
		return ArchiveResult{}, ErrStorage
	}
	result := ArchiveResult{Result: projectarchive.Result{ProjectID: input.ProjectID, StorageID: stored.ID, Manifest: manifest, Bytes: int64(len(artifact))}}
	v := &result.Verification
	if p.config.SkipVerification {
		v.Error = "post-upload verification was skipped"
		return result, nil
	}
	download, err := p.read(ctx, storage, stored.ID)
	if err == nil {
		v.Downloaded = true
		v.ChecksumMatched = sha256.Sum256(download) == sha256.Sum256(artifact)
		if v.ChecksumMatched {
			_, err = inspectArtifact(download, p.config.MaxArtifactBytes, p.config.MaxUncompressedBytes, v)
		} else {
			err = projectarchive.ErrArtifact
		}
	}
	if err != nil {
		v.Error = "uploaded artifact did not pass read-back verification"
		result.OrphanCleanup.Attempted = true
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		defer cancel()
		if err := storage.Delete(cleanup, stored.ID); err == nil || errors.Is(err, uploads.ErrMissing) {
			result.OrphanCleanup.Deleted = true
		} else {
			result.OrphanCleanup.Error = "unverified artifact could not be removed"
		}
	}
	result.Verified = v.Verified()
	return result, nil
}

func (p *Provider) Restore(ctx context.Context, input projectarchive.RestoreInput) (projectarchive.RestoreResult, error) {
	if strings.TrimSpace(input.ProjectID) == "" || input.ExpectedSHA256 != "" && !digestSyntax.MatchString(input.ExpectedSHA256) {
		return projectarchive.RestoreResult{}, projectarchive.ErrInput
	}
	archive, _, err := p.load(ctx, input.StorageID)
	if err != nil {
		return projectarchive.RestoreResult{}, err
	}
	if input.ExpectedSHA256 != "" && archive.manifest.Parts.SHA256 != input.ExpectedSHA256 {
		return projectarchive.RestoreResult{}, projectarchive.ErrArtifact
	}
	result := projectarchive.RestoreResult{ProjectID: input.ProjectID, Manifest: archive.manifest, Parts: make([]projectarchive.Part, 0, len(archive.parts))}
	for _, member := range archive.parts {
		result.Parts = append(result.Parts, member.Part)
	}
	return result, nil
}

func (p *Provider) Status(ctx context.Context, storageID string) (*projectarchive.Status, error) {
	archive, size, err := p.load(ctx, storageID)
	if errors.Is(err, projectarchive.ErrMissing) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &projectarchive.Status{
		ProjectID: archive.manifest.ProjectID, StorageID: storageID, ArchivedAt: archive.manifest.CreatedAt, Bytes: size, Manifest: archive.manifest,
	}, nil
}

func (p *Provider) Remove(ctx context.Context, storageID string) error {
	if !validID(storageID) {
		return projectarchive.ErrInput
	}
	storage, err := p.storage()
	if err != nil {
		return err
	}
	if err := storage.Delete(ctx, storageID); err != nil && !errors.Is(err, uploads.ErrMissing) {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return ErrStorage
	}
	return nil
}

func (p *Provider) load(ctx context.Context, storageID string) (decodedArchive, int64, error) {
	if !validID(storageID) {
		return decodedArchive{}, 0, projectarchive.ErrInput
	}
	storage, err := p.storage()
	if err != nil {
		return decodedArchive{}, 0, err
	}
	data, err := p.read(ctx, storage, storageID)
	if err != nil {
		return decodedArchive{}, 0, err
	}
	archive, err := inspectArtifact(data, p.config.MaxArtifactBytes, p.config.MaxUncompressedBytes, &projectarchive.Verification{})
	return archive, int64(len(data)), err
}

func (p *Provider) read(ctx context.Context, storage uploads.Provider, storageID string) ([]byte, error) {
	body, err := storage.Get(ctx, storageID)
	if ctx.Err() != nil {
		if body != nil {
			_ = body.Close()
		}
		return nil, ctx.Err()
	}
	if errors.Is(err, uploads.ErrMissing) || err == nil && body == nil {
		return nil, projectarchive.ErrMissing
	}
	if err != nil {
		return nil, ErrStorage
	}
	defer body.Close()
	data, err := io.ReadAll(io.LimitReader(body, p.config.MaxArtifactBytes+1))
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if err != nil {
		return nil, ErrStorage
	}
	if int64(len(data)) > p.config.MaxArtifactBytes {
		return nil, projectarchive.ErrTooLarge
	}
	return data, nil
}

func validID(id string) bool {
	return id != "" && len(id) <= 2048 && strings.TrimSpace(id) == id && !strings.ContainsAny(id, "\x00\r\n")
}
