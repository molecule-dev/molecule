package github

import (
	"os"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/core/gitprovider"
)

func TestGitHubReadOnlyVendorLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_GITHUB_VENDOR") != "1" {
		t.Skip("set MOLECULE_TEST_GITHUB_VENDOR=1 to allow authenticated GitHub read-only checks")
	}
	var token string
	for _, key := range []string{"MOLECULE_TEST_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN", "GITHUB_API_TOKEN", "GITHUB_PERSONAL_ACCESS_TOKEN", "GITHUB_ACCESS_TOKEN"} {
		if value := os.Getenv(key); value != "" {
			token = value
			break
		}
	}
	if token == "" {
		t.Fatal("GitHub API credential is absent")
	}
	provider, err := New(Config{})
	if err != nil {
		t.Fatal(err)
	}
	const reference = "molecule-dev/molecule"
	repo, err := provider.GetRepository(t.Context(), gitprovider.LookupInput{Token: token, Path: reference})
	if err != nil {
		t.Fatalf("authenticated known repository lookup failed: %v", err)
	}
	if repo == nil || !strings.EqualFold(repo.FullName, reference) || repo.URL != "https://github.com/molecule-dev/molecule.git" ||
		repo.DefaultBranch == nil || *repo.DefaultBranch == "" {
		t.Fatal("GitHub lookup did not return the expected clone metadata")
	}
	list, err := provider.ListRepositories(t.Context(), gitprovider.ListInput{Token: token, Page: 1, PerPage: 1})
	if err != nil {
		t.Fatalf("authenticated repository listing failed: %v", err)
	}
	if list == nil || len(list) > 1 {
		t.Fatal("GitHub listing violated the requested pagination")
	}
}
