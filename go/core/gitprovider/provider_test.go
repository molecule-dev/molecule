package gitprovider_test

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/gitprovider/gitea"
	"github.com/molecule-dev/molecule/go/bonds/gitprovider/github"
	"github.com/molecule-dev/molecule/go/bonds/gitprovider/gitlab"
	"github.com/molecule-dev/molecule/go/bonds/gitprovider/smolforge"
	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/gitprovider"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

type fixture struct {
	id, defaultBase, listPath, lookupPath, pageSize, auth, accept string
	listQuery                                                     url.Values
	newProvider                                                   func(github.Config) (gitprovider.Provider, error)
	payload                                                       string
	wrapped                                                       bool
}

var fixtureProviders = []fixture{
	{id: "github", defaultBase: "https://api.github.com", listPath: "/api/v3/user/repos", lookupPath: "/api/v3/repos/go-team/go-fixture%20%3F%23",
		pageSize: "per_page", auth: "Bearer", accept: "application/vnd.github+json", listQuery: url.Values{"sort": {"pushed"}, "affiliation": {"owner,collaborator,organization_member"}},
		newProvider: github.New, payload: `{"full_name":"go-team/go-fixture","clone_url":"https://forge.example/go-team/go-fixture.git","private":true,"default_branch":"go-main","size":3,"pushed_at":"2026-12-07T19:30:00Z","description":"go-synthetic"}`},
	{id: "gitlab", defaultBase: "https://gitlab.com/api/v4", listPath: "/api/v4/projects", lookupPath: "/api/v4/projects/go-team%2Fgo-fixture%20%3F%23",
		pageSize: "per_page", auth: "Bearer", listQuery: url.Values{"membership": {"true"}, "order_by": {"last_activity_at"}, "sort": {"desc"}, "statistics": {"true"}},
		newProvider: gitlab.New, payload: `{"path_with_namespace":"go-team/go-fixture","http_url_to_repo":"https://forge.example/go-team/go-fixture.git","visibility":"internal","default_branch":"go-main","statistics":{"repository_size":2600},"last_activity_at":"2026-12-07T19:30:00Z","description":"go-synthetic"}`},
	{id: "gitea", defaultBase: "https://gitea.com/api/v1", listPath: "/api/v1/user/repos", lookupPath: "/api/v1/repos/go-team/go-fixture%20%3F%23",
		pageSize: "limit", auth: "token", accept: "application/json", newProvider: gitea.New,
		payload: `{"full_name":"go-team/go-fixture","clone_url":"https://forge.example/go-team/go-fixture.git","private":true,"default_branch":"go-main","size":3,"updated_at":"2026-12-07T19:30:00Z","description":"go-synthetic"}`},
	{id: "smolforge", defaultBase: "https://forge.smol.ai/api", listPath: "/api/repos", lookupPath: "/api/repos/go-team/go-fixture%20%3F%23",
		pageSize: "per_page", auth: "Bearer", accept: "application/json", newProvider: smolforge.New, wrapped: true,
		payload: `{"name":"go-fixture","owner":{"username":"go-team"},"visibility":"private","default_branch":"go-main","created_at":"2026-12-07T19:30:00Z","description":"go-synthetic"}`},
}

func TestNamedGitProviderRegistry(t *testing.T) {
	registry := new(bond.Registry)
	for _, test := range fixtureProviders {
		provider, err := test.newProvider(github.Config{})
		if err != nil {
			t.Fatal(err)
		}
		if err := gitprovider.Register(registry, provider); err != nil {
			t.Fatal(err)
		}
	}
	initial, err := gitprovider.List(registry)
	if err != nil {
		t.Fatal(err)
	}
	var ids []string
	for _, provider := range initial {
		ids = append(ids, provider.ID())
	}
	if !slices.Equal(ids, []string{"gitea", "github", "gitlab", "smolforge"}) {
		t.Fatalf("registry snapshot out of order: %v", ids)
	}
	if _, err := gitprovider.Require(registry, "absent"); !errors.Is(err, gitprovider.ErrNoProvider) || !strings.Contains(err.Error(), "github, gitlab") {
		t.Fatalf("registry did not identify available bonds: %v", err)
	}
	newGithub, _ := github.New(github.Config{Hosts: []string{"go-git.example"}})
	if err := gitprovider.Register(registry, newGithub); err != nil {
		t.Fatal(err)
	}
	resolved, ok := gitprovider.Get(registry, "github")
	if !ok || resolved != newGithub || !gitprovider.Has(registry, "github") {
		t.Fatal("registry did not retain a provider replacement")
	}
	gitprovider.Clear(registry)
	if gitprovider.Has(registry, "github") {
		t.Fatal("cleared git providers still resolve")
	}
}

func TestGitProviderWire(t *testing.T) {
	for _, test := range fixtureProviders {
		t.Run(test.id, func(t *testing.T) {
			const token = "go-fixture-token"
			var received atomic.Int64
			var redirects atomic.Int64
			target := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
				redirects.Add(1)
			}))
			defer target.Close()
			server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				received.Add(1)
				w.Header().Set("Content-Type", "application/json")
				if r.Method != http.MethodGet || r.UserAgent() != "molecule-dev" || r.Header.Get("Accept") != test.accept {
					t.Error("method or provider headers differ")
				}
				query := r.URL.Query()
				if r.URL.EscapedPath() == test.listPath {
					if r.Header.Get("Authorization") != test.auth+" "+token || query.Get("page") != "2" || query.Get(test.pageSize) != "7" {
						t.Error("listing did not forward the expected scheme and pagination")
					}
					for key := range test.listQuery {
						if query.Get(key) != test.listQuery.Get(key) {
							t.Errorf("incorrect list query parameter %s", key)
						}
					}
					if test.wrapped {
						_, _ = fmt.Fprintf(w, "{\"repositories\":[%s,{\"name\":\"incomplete\"}]}", test.payload)
					} else {
						_, _ = fmt.Fprintf(w, "[%s,{}]", test.payload)
					}
					return
				}
				if strings.HasSuffix(r.URL.Path, "go-not-found") {
					w.WriteHeader(http.StatusNotFound)
					return
				}
				if strings.HasSuffix(r.URL.Path, "go-redirect") {
					http.Redirect(w, r, target.URL, http.StatusFound)
					return
				}
				if test.wrapped && strings.HasSuffix(r.URL.Path, "go-bare") {
					_, _ = fmt.Fprint(w, test.payload)
					return
				}
				if r.URL.EscapedPath() != test.lookupPath || r.Header.Get("Authorization") != "" {
					t.Error("public lookup did not preserve the provider path and omit authorization")
				}
				if test.id == "gitlab" && query.Get("statistics") != "true" {
					t.Error("GitLab lookup omitted statistics")
				}
				if test.wrapped {
					_, _ = fmt.Fprintf(w, "{\"repository\":%s}", test.payload)
				} else {
					_, _ = fmt.Fprint(w, test.payload)
				}
			}))
			defer server.Close()
			address, err := url.Parse(server.URL)
			if err != nil {
				t.Fatal(err)
			}
			client, err := nethttp.New(nethttp.Config{Transport: server.Client().Transport, RejectRedirects: true})
			if err != nil {
				t.Fatal(err)
			}
			provider, err := test.newProvider(github.Config{Hosts: []string{address.Host}, Client: client})
			if err != nil {
				t.Fatal(err)
			}
			if base, err := provider.APIBaseForHost(""); err != nil || base != test.defaultBase {
				t.Fatalf("incorrect default API origin: %s (%v)", base, err)
			}
			if test.wrapped {
				if auth, ok := provider.Authentication().(gitprovider.PersonalAccessToken); !ok || auth.TokensURL == "" {
					t.Fatal("personal-access-token provider requires authorization discovery")
				}
				if _, ok := provider.BasicAuthUsername(); ok {
					t.Fatal("personal-access-token provider supplied a fixed clone username")
				}
			} else {
				auth, ok := provider.Authentication().(gitprovider.OAuth)
				username, found := provider.BasicAuthUsername()
				if !ok || !found || auth.Scope == "" || auth.AuthorizeURL == "" || auth.TokenURL == "" || username == "" {
					t.Fatal("OAuth provider metadata omitted a required field")
				}
			}
			ctx := t.Context()
			input := gitprovider.ListInput{Host: address.Host, Token: token, Page: 2, PerPage: 7}
			list, err := provider.ListRepositories(ctx, input)
			if err != nil || len(list) != 1 {
				t.Fatalf("lookup failed to retain exactly one cloneable listing result: %v", err)
			}
			repo := list[0]
			if repo.FullName != "go-team/go-fixture" || repo.Private == nil || !*repo.Private ||
				repo.DefaultBranch == nil || *repo.DefaultBranch != "go-main" || repo.UpdatedAt == nil || *repo.UpdatedAt != "2026-12-07T19:30:00Z" ||
				repo.Description == nil || *repo.Description != "go-synthetic" {
				t.Fatal("provider did not normalize the repository metadata")
			}
			if test.wrapped && (repo.SizeKB != nil || repo.URL != server.URL+"/go-team/go-fixture.git") ||
				!test.wrapped && (repo.SizeKB == nil || *repo.SizeKB != 3 || repo.URL != "https://forge.example/go-team/go-fixture.git") {
				t.Fatal("provider did not normalize repository size and clone URL")
			}
			lookup, err := provider.GetRepository(ctx, gitprovider.LookupInput{Host: address.Host, Path: "go-team/go-fixture ?#"})
			if err != nil || lookup == nil || lookup.URL != repo.URL {
				t.Fatalf("escaped repository lookup failed: %v", err)
			}
			if test.wrapped {
				bare, err := provider.GetRepository(ctx, gitprovider.LookupInput{Host: address.Host, Path: "go-team/go-bare", Token: token})
				if err != nil || bare == nil || bare.URL != repo.URL {
					t.Fatal("SmolForge bare repository response did not normalize")
				}
			}
			absent, err := provider.GetRepository(ctx, gitprovider.LookupInput{Host: address.Host, Path: "go-team/go-not-found"})
			if err != nil || absent != nil {
				t.Fatal("not-found response did not resolve to an absent repository")
			}
			_, err = provider.GetRepository(ctx, gitprovider.LookupInput{Host: address.Host, Token: token, Path: "go-team/go-redirect"})
			if !errors.Is(err, gitprovider.ErrUpstream) || redirects.Load() != 0 {
				t.Fatal("credentialed redirect left the forge origin")
			}
			before := received.Load()
			for _, host := range []string{"forge.example", "go-git.example@forge.example", address.Host + "/api", address.Host + "?p=1"} {
				input.Host = host
				if _, err := provider.ListRepositories(ctx, input); !errors.Is(err, gitprovider.ErrHost) {
					t.Error("unconfigured host accepted a repository request")
				}
			}
			for _, path := range []string{"go-team/../outside", "go-team//go-repo", "go-team\\go-repo"} {
				if _, err := provider.GetRepository(ctx, gitprovider.LookupInput{Host: address.Host, Path: path, Token: token}); !errors.Is(err, gitprovider.ErrInput) {
					t.Error("malformed repository path accepted")
				}
			}
			if received.Load() != before {
				t.Fatal("validation failure still sent a request")
			}
			header, err := provider.APIHeaders("go-bad\r\nother-header")
			if header != nil || !errors.Is(err, gitprovider.ErrInput) {
				t.Fatal("malformed authorization value was accepted")
			}
			encoded, err := json.Marshal(repo)
			if err != nil || !json.Valid(encoded) || !strings.Contains(string(encoded), "\"fullName\"") {
				t.Fatal("normalized output lost the public JSON keys")
			}
		})
	}
}
