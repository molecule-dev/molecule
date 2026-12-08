// Package deploytarget publishes releases that can be served independently.
package deploytarget

import (
	"context"
	"errors"
)

const Category = "deploy-target"

type Hosts string

type UnmatchedPaths string
type Phase string

const (
	StaticFiles Hosts = "static-files"
	AppServer   Hosts = "app-server"

	ServeIndex UnmatchedPaths = "serve-index"
	NotFound   UnmatchedPaths = "not-found"

	Building   Phase = "building"
	Publishing Phase = "publishing"

	StaticManifestFormat = "molecule-static-site/1"
)

var (
	ErrInput     = errors.New("deploy target: invalid request")
	ErrCancelled = errors.New("deploy target: cancelled")
	ErrExists    = errors.New("deploy target: release already exists")
	ErrBusy      = errors.New("deploy target: release has an operation in progress")
	ErrRemote    = errors.New("deploy target: object store operation failed")
	ErrCleanup   = errors.New("deploy target: release cleanup failed")
)

type File struct {
	Path        string `json:"path"`
	Body        []byte `json:"body"`
	ContentType string `json:"contentType,omitempty"`
}

type Routing struct {
	BasePath       *string        `json:"basePath"`
	UnmatchedPaths UnmatchedPaths `json:"unmatchedPaths"`
}

type Request struct {
	SiteID      string             `json:"siteId"`
	ReleaseID   string             `json:"releaseId"`
	Files       []File             `json:"files,omitempty"`
	Routing     Routing            `json:"routing"`
	Env         map[string]string  `json:"env,omitempty"`
	Log         func(string) error `json:"-"`
	OnPhase     func(Phase) error  `json:"-"`
	IsCancelled func() bool        `json:"-"`
}

func (Request) String() string     { return "Deployment request" }
func (r Request) GoString() string { return r.String() }

type Origin struct {
	Kind         string `json:"kind"`
	URL          string `json:"url,omitempty"`
	FilesBaseURL string `json:"filesBaseUrl,omitempty"`
	ManifestURL  string `json:"manifestUrl,omitempty"`
}

type Release struct {
	Target    string  `json:"target"`
	SiteID    string  `json:"siteId"`
	ReleaseID string  `json:"releaseId"`
	Origin    Origin  `json:"origin"`
	URL       *string `json:"url"`
	Routing   Routing `json:"routing"`
	FileCount int     `json:"fileCount"`
	Bytes     int64   `json:"bytes"`
}

type ManifestEntry struct {
	ContentType string `json:"contentType"`
	Size        int64  `json:"size"`
	ETag        string `json:"etag"`
}

type Manifest struct {
	Format      string                   `json:"format"`
	SiteID      string                   `json:"siteId"`
	ReleaseID   string                   `json:"releaseId"`
	PublishedAt string                   `json:"publishedAt"`
	Routing     Routing                  `json:"routing"`
	Files       map[string]ManifestEntry `json:"files"`
}

type RemoveOptions struct {
	KeepReleaseIDs []string `json:"keepReleaseIds,omitempty"`
}

type Provider interface {
	Name() string
	Hosts() Hosts
	Deploy(context.Context, Request) (Release, error)
	Remove(context.Context, string, RemoveOptions) error
}
