// Package projectarchive defines project archives and external-state snapshot bonds.
package projectarchive

import (
	"context"
	"errors"
	"io/fs"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const FormatVersion = 3
const Category = "project-archive"
const ExternalStateCategory = "project-archive-external-state"

var (
	ErrNoProvider = errors.New("project archive: provider is not configured")
	ErrInput      = errors.New("project archive: invalid request")
	ErrMissing    = errors.New("project archive: artifact was not found")
	ErrArtifact   = errors.New("project archive: artifact could not be authenticated")
	ErrTooLarge   = errors.New("project archive: storage or decompression limit exceeded")
)

type Part struct {
	Path    string
	Content []byte
	Mode    *fs.FileMode
	Kind    *string
	Meta    map[string]string
}

type Input struct {
	ProjectID     string
	Parts         []Part
	Metadata      map[string]string
	MinParts      *int
	RequiredPaths []string
}

type Entry struct {
	Path  string             `json:"path"`
	Bytes int64              `json:"bytes"`
	Kind  *string            `json:"kind,omitempty"`
	Meta  *map[string]string `json:"meta,omitempty"`
}

type PartsDigest struct {
	Count  int    `json:"count"`
	Bytes  int64  `json:"bytes"`
	SHA256 string `json:"sha256"`
}

type Manifest struct {
	FormatVersion int                `json:"formatVersion"`
	ProjectID     string             `json:"projectId"`
	CreatedAt     string             `json:"createdAt"`
	Parts         PartsDigest        `json:"parts"`
	Entries       []Entry            `json:"entries"`
	Metadata      *map[string]string `json:"metadata,omitempty"`
}

type Verification struct {
	Downloaded      bool   `json:"downloaded"`
	ChecksumMatched bool   `json:"checksumMatched"`
	ManifestParsed  bool   `json:"manifestParsed"`
	EntriesMatched  bool   `json:"entriesMatched"`
	DigestMatched   bool   `json:"digestMatched"`
	Error           string `json:"error,omitempty"`
}

func (v Verification) Verified() bool {
	return v.Downloaded && v.ChecksumMatched && v.ManifestParsed && v.EntriesMatched && v.DigestMatched && v.Error == ""
}

type Result struct {
	ProjectID    string       `json:"projectId"`
	StorageID    string       `json:"storageId"`
	Manifest     Manifest     `json:"manifest"`
	Bytes        int64        `json:"bytes"`
	Verified     bool         `json:"verified"`
	Verification Verification `json:"verification"`
}

type RestoreInput struct {
	ProjectID string
	StorageID string
	// ExpectedSHA256 checks a digest saved separately from the artifact by the caller.
	ExpectedSHA256 string
}

type RestoreResult struct {
	ProjectID string
	Manifest  Manifest
	Parts     []Part
}

type Status struct {
	ProjectID  string   `json:"projectId"`
	StorageID  string   `json:"storageId"`
	ArchivedAt string   `json:"archivedAt"`
	Bytes      int64    `json:"bytes"`
	Manifest   Manifest `json:"manifest"`
}

// Provider binds generic archive parts to storage and verifies stored bytes on read-back.
type Provider interface {
	Archive(context.Context, Input) (Result, error)
	Restore(context.Context, RestoreInput) (RestoreResult, error)
	Status(ctx context.Context, storageID string) (*Status, error)
	Remove(ctx context.Context, storageID string) error
}

func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

func GetProvider(registry *bond.Registry) (Provider, bool) {
	if registry == nil {
		return nil, false
	}
	return bond.Get[Provider](registry, Category)
}

func HasProvider(registry *bond.Registry) bool {
	_, found := GetProvider(registry)
	return found
}

func RequireProvider(registry *bond.Registry) (Provider, error) {
	if provider, found := GetProvider(registry); found {
		return provider, nil
	}
	return nil, ErrNoProvider
}
