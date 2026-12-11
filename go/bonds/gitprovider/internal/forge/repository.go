package forge

import "github.com/molecule-dev/molecule/go/core/gitprovider"

type CommonRepository struct {
	FullName      string `json:"full_name"`
	CloneURL      string `json:"clone_url"`
	Private       *bool
	DefaultBranch *string `json:"default_branch"`
	Size          *int64
	UpdatedAt     *string `json:"updated_at"`
	PushedAt      *string `json:"pushed_at"`
	Description   *string
}

func (r CommonRepository) Normalize(updatedAt *string) *gitprovider.Repository {
	return Cloneable(gitprovider.Repository{
		FullName: r.FullName, URL: r.CloneURL, Private: r.Private, DefaultBranch: r.DefaultBranch,
		SizeKB: r.Size, UpdatedAt: updatedAt, Description: r.Description,
	})
}
