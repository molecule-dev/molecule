package supabase

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/core/externalauth"
)

func TestPublishedSupabaseUserVerificationMatchesGo(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_SUPABASE_AUTH_NODE_DIR")
	if fixture == "" {
		t.Skip("requires a pinned published Supabase provider")
	}
	if !filepath.IsAbs(fixture) {
		t.Fatal("configure an absolute path for the Supabase reference")
	}
	var calls atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Method != http.MethodGet || r.URL.Path != "/auth/v1/user" || r.Header.Get("Apikey") != "go-public-fixture" {
			t.Error("both runtimes must verify the user through the public auth endpoint")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.Header.Get("Authorization") {
		case "Bearer go-good":
			_, _ = w.Write([]byte(`{"id":"go-verified-user","email":"go-user@example.invalid","role":"authenticated"}`))
		case "Bearer go-no-email":
			_, _ = w.Write([]byte(`{"id":"go-without-email","email":null}`))
		case "Bearer go-invalid":
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"code":"bad_jwt","message":"fixture authorization failed"}`))
		default:
			t.Error("the verifier sent an unexpected user token")
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	defer server.Close()
	provider, err := New(Config{URL: server.URL, AnonKey: "go-public-fixture"})
	if err != nil || provider.HasServiceRole() {
		t.Fatal("a public verification key should work without a service role")
	}
	var got []*externalauth.User
	for _, token := range []string{"go-good", "go-no-email", "go-invalid", ""} {
		user, err := provider.VerifyUserToken(t.Context(), token)
		if err != nil {
			t.Fatal("Go verification returned a transport error")
		}
		got = append(got, user)
	}
	command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", publishedSupabaseAuth, server.URL)
	command.Dir = fixture
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	stdout, err := command.Output()
	var reference []*externalauth.User
	if err != nil || json.Unmarshal(stdout, &reference) != nil || !reflect.DeepEqual(got, reference) {
		t.Fatal("Go and the published Supabase provider verified different users")
	}
	if calls.Load() != 6 || got[0] == nil || got[0].UserID != "go-verified-user" || got[1] == nil || got[1].Email != nil || got[2] != nil || got[3] != nil {
		t.Fatal("the providers did not distinguish verified, anonymous and invalid identities")
	}
}

const publishedSupabaseAuth = `
import {configureSupabase,hasServiceRole,provider} from '@molecule/api-external-auth-supabase';
configureSupabase({url:process.argv[1],anonKey:'go-public-fixture'});
if (hasServiceRole()) throw Error('unexpected service role');
const users=[];
for (const token of ['go-good','go-no-email','go-invalid','']) users.push(await provider.verifyUserToken(token));
process.stdout.write(JSON.stringify(users));
`
