// Package gitea supports Gitea, Forgejo and other Gitea-compatible instances.
package gitea

import (
	"github.com/molecule-dev/molecule/go/bonds/gitprovider/internal/forge"
	"github.com/molecule-dev/molecule/go/core/gitprovider"
)

type Config = forge.Config

func New(config Config) (gitprovider.Provider, error) {
	return forge.New(config, forge.Definition[forge.CommonRepository]{
		ID: "gitea", Label: "Gitea", DefaultHost: "gitea.com", APIPath: "/api/v1",
		Auth:          gitprovider.OAuth{AuthorizeURL: "https://gitea.com/login/oauth/authorize", TokenURL: "https://gitea.com/login/oauth/access_token", Scope: "write:repository"},
		BasicUsername: "x-access-token", Accept: "application/json", Scheme: "token",
		ListPath: "/user/repos", LookupPath: "/repos/", PageSize: "limit",
		Normalize: func(repository forge.CommonRepository, _ string) *gitprovider.Repository {
			return repository.Normalize(repository.UpdatedAt)
		},
	})
}
