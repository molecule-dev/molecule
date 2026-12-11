package app

import (
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/bonds/externalauth/supabase"
	"github.com/molecule-dev/molecule/go/core/externalauth"
)

func TestApplicationBondsExternalAuthentication(t *testing.T) {
	project := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/auth/v1/user" || r.Header.Get("Authorization") != "Bearer go-account-token" ||
			r.Header.Get("Apikey") != "go-app-public" {
			t.Error("application sent an unexpected identity request")
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"id":"go-external-account","email":"go-app@example.invalid"}`)
	}))
	defer project.Close()
	provider, err := supabase.New(supabase.Config{URL: project.URL, AnonKey: "go-app-public"})
	if err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct {
		name     string
		provider externalauth.Provider
	}{
		{"go-selected", provider},
		{"go-unselected", nil},
	} {
		t.Run(test.name, func(t *testing.T) {
			pool, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), test.name+".sqlite"))
			if err != nil {
				t.Fatal(err)
			}
			fixture := newResourceFixture(t, Config{Database: pool, Resources: []Resource{ResourceUser}, ExternalAuth: test.provider})
			user, err := externalauth.VerifyUserToken(t.Context(), fixture.runtime.Registry(), "go-account-token")
			if test.provider == nil {
				if !errors.Is(err, externalauth.ErrUnbonded) || user != nil {
					t.Fatal("the application without a provider resolved an external identity")
				}
				return
			}
			if err != nil || user == nil || user.UserID != "go-external-account" || user.Email == nil || *user.Email != "go-app@example.invalid" {
				t.Fatal("the configured application could not verify the fixture identity")
			}
		})
	}
}
