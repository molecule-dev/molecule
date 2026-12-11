// Package gitlab implements GitLab and trusted self-hosted GitLab bonds.
package gitlab

import (
	"net/url"

	"github.com/molecule-dev/molecule/go/bonds/gitprovider/internal/forge"
	"github.com/molecule-dev/molecule/go/core/gitprovider"
)

type Config = forge.Config

type project struct {
	FullName      string `json:"path_with_namespace"`
	CloneURL      string `json:"http_url_to_repo"`
	Visibility    *string
	DefaultBranch *string `json:"default_branch"`
	Statistics    struct {
		SizeBytes *int64 `json:"repository_size"`
	}
	UpdatedAt   *string `json:"last_activity_at"`
	Description *string
}

func New(config Config) (gitprovider.Provider, error) {
	return forge.New(config, forge.Definition[project]{
		ID: "gitlab", Label: "GitLab", DefaultHost: "gitlab.com", APIPath: "/api/v4",
		Auth:          gitprovider.OAuth{AuthorizeURL: "https://gitlab.com/oauth/authorize", TokenURL: "https://gitlab.com/oauth/token", Scope: "read_api read_repository write_repository"},
		BasicUsername: "oauth2", Scheme: "Bearer", SinglePathSegment: true,
		ListPath: "/projects", LookupPath: "/projects/", PageSize: "per_page",
		ListQuery:   url.Values{"membership": {"true"}, "order_by": {"last_activity_at"}, "sort": {"desc"}, "statistics": {"true"}},
		LookupQuery: url.Values{"statistics": {"true"}},
		Normalize:   normalize,
	})
}

func normalize(input project, _ string) *gitprovider.Repository {
	var size *int64
	if bytes := input.Statistics.SizeBytes; bytes != nil && *bytes >= 0 {
		kilobytes := *bytes/1024 + (*bytes%1024)/512
		size = &kilobytes
	}
	return forge.Cloneable(gitprovider.Repository{
		FullName: input.FullName, URL: input.CloneURL, Private: forge.Private(input.Visibility), DefaultBranch: input.DefaultBranch,
		SizeKB: size, UpdatedAt: input.UpdatedAt, Description: input.Description,
	})
}
