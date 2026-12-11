// Package smolforge implements SmolForge repository discovery with a personal access token.
package smolforge

import (
	"strings"

	"github.com/molecule-dev/molecule/go/bonds/gitprovider/internal/forge"
	"github.com/molecule-dev/molecule/go/core/gitprovider"
)

type Config = forge.Config

type repository struct {
	Name          string
	Visibility    *string
	Description   *string
	DefaultBranch *string `json:"default_branch"`
	CreatedAt     *string `json:"created_at"`
	UpdatedAt     *string `json:"updated_at"`
	Owner         struct{ Username string }
}

func New(config Config) (gitprovider.Provider, error) {
	return forge.New(config, forge.Definition[repository]{
		ID: "smolforge", Label: "SmolForge", DefaultHost: "forge.smol.ai", APIPath: "/api",
		Auth:   gitprovider.PersonalAccessToken{TokensURL: "https://forge.smol.ai/settings/tokens"},
		Accept: "application/json", Scheme: "Bearer", Wrapped: true,
		ListPath: "/repos", LookupPath: "/repos/", PageSize: "per_page",
		Normalize: normalize,
	})
}

func normalize(input repository, host string) *gitprovider.Repository {
	if strings.ContainsRune(input.Owner.Username, '/') || strings.ContainsRune(input.Name, '/') {
		return nil
	}
	name := input.Owner.Username + "/" + input.Name
	parts, valid := forge.PathSegments(name)
	if !valid {
		return nil
	}
	updated := input.UpdatedAt
	if updated == nil {
		updated = input.CreatedAt
	}
	return forge.Cloneable(gitprovider.Repository{
		FullName: name, URL: "https://" + host + "/" + forge.EncodePath(parts) + ".git", Private: forge.Private(input.Visibility),
		DefaultBranch: input.DefaultBranch, UpdatedAt: updated, Description: input.Description,
	})
}
