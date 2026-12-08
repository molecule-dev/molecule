// Package github provides public GitHub and configured GitHub Enterprise bonds.
package github

import (
	"net/url"

	"github.com/molecule-dev/molecule/go/bonds/gitprovider/internal/forge"
	"github.com/molecule-dev/molecule/go/core/gitprovider"
)

type Config = forge.Config

func New(config Config) (gitprovider.Provider, error) {
	return forge.New(config, forge.Definition[forge.CommonRepository]{
		ID: "github", Label: "GitHub", DefaultHost: "github.com", DefaultAPI: "https://api.github.com", APIPath: "/api/v3",
		Auth:          gitprovider.OAuth{AuthorizeURL: "https://github.com/login/oauth/authorize", TokenURL: "https://github.com/login/oauth/access_token", Scope: "repo"},
		BasicUsername: "x-access-token", Accept: "application/vnd.github+json", Scheme: "Bearer",
		ListPath: "/user/repos", LookupPath: "/repos/", PageSize: "per_page",
		ListQuery: url.Values{"sort": {"pushed"}, "affiliation": {"owner,collaborator,organization_member"}},
		Normalize: func(repository forge.CommonRepository, _ string) *gitprovider.Repository {
			return repository.Normalize(repository.PushedAt)
		},
	})
}
