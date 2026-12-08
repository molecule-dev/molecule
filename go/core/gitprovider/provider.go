// Package gitprovider defines cloneable repository metadata and named forge bonds.
package gitprovider

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"slices"
	"strings"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "gitProvider"

var (
	ErrNoProvider = errors.New("git provider: no matching provider is wired")
	ErrInput      = errors.New("git provider: invalid request")
	ErrHost       = errors.New("git provider: host is not configured")
	ErrUpstream   = errors.New("git provider: upstream request failed")
	ErrOutput     = errors.New("git provider: invalid upstream response")
)

type Repository struct {
	FullName      string  `json:"fullName"`
	URL           string  `json:"url"`
	Private       *bool   `json:"private"`
	DefaultBranch *string `json:"defaultBranch"`
	SizeKB        *int64  `json:"sizeKb"`
	UpdatedAt     *string `json:"updatedAt"`
	Description   *string `json:"description"`
}

type Authentication interface{ authentication() }

type OAuth struct {
	AuthorizeURL string
	TokenURL     string
	Scope        string
}

type PersonalAccessToken struct {
	TokensURL string
}

func (OAuth) authentication()               {}
func (PersonalAccessToken) authentication() {}

type ListInput struct {
	Host    string
	Token   string
	Page    int
	PerPage int
}

type LookupInput struct {
	Host  string
	Token string
	Path  string
}

type Provider interface {
	ID() string
	Label() string
	DefaultHost() string
	Authentication() Authentication
	BasicAuthUsername() (string, bool)
	APIBaseForHost(host string) (string, error)
	APIHeaders(token string) (http.Header, error)
	ListRepositories(context.Context, ListInput) ([]Repository, error)
	GetRepository(context.Context, LookupInput) (*Repository, error)
}

func Register(registry *bond.Registry, provider Provider) error {
	if registry == nil || provider == nil {
		return ErrInput
	}
	id := provider.ID()
	if id == "" {
		return ErrInput
	}
	return bond.ReplaceNamed(registry, Category, id, provider)
}

func Get(registry *bond.Registry, id string) (Provider, bool) {
	if registry == nil {
		return nil, false
	}
	return bond.GetNamed[Provider](registry, Category, id)
}

func Has(registry *bond.Registry, id string) bool {
	_, found := Get(registry, id)
	return found
}

func Require(registry *bond.Registry, id string) (Provider, error) {
	if provider, ok := Get(registry, id); ok {
		return provider, nil
	}
	providers, err := List(registry)
	if err != nil {
		return nil, err
	}
	ids := make([]string, 0, len(providers))
	for _, provider := range providers {
		ids = append(ids, provider.ID())
	}
	if len(ids) == 0 {
		return nil, fmt.Errorf("%w for %q; register a git provider in setup", ErrNoProvider, id)
	}
	return nil, fmt.Errorf("%w for %q; wired: %s", ErrNoProvider, id, strings.Join(ids, ", "))
}

func List(registry *bond.Registry) ([]Provider, error) {
	if registry == nil {
		return []Provider{}, nil
	}
	snapshot, err := bond.Named[Provider](registry, Category)
	if err != nil {
		return nil, err
	}
	providers := make([]Provider, 0, len(snapshot))
	for _, id := range slices.Sorted(maps.Keys(snapshot)) {
		providers = append(providers, snapshot[id])
	}
	return providers, nil
}

func Clear(registry *bond.Registry) {
	if registry != nil {
		registry.Clear(Category)
	}
}
