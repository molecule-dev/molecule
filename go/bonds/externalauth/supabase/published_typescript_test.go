package supabase

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/core/externalauth"
	"github.com/molecule-dev/molecule/go/core/httpclient"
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
		case "Bearer go-malformed-email":
			_, _ = w.Write([]byte(`{"id":"go-verified-phone-user","email":42}`))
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
	for _, token := range []string{"go-good", "go-no-email", "go-malformed-email", "go-invalid", ""} {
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
	if calls.Load() != 8 || got[0] == nil || got[0].UserID != "go-verified-user" || got[1] == nil || got[1].Email != nil ||
		got[2] == nil || got[2].UserID != "go-verified-phone-user" || got[2].Email != nil || got[3] != nil || got[4] != nil {
		t.Fatal("the providers did not distinguish verified, anonymous and invalid identities")
	}
}

const publishedSupabaseAuth = `
import {configureSupabase,hasServiceRole,provider} from '@molecule/api-external-auth-supabase';
configureSupabase({url:process.argv[1],anonKey:'go-public-fixture'});
if (hasServiceRole()) throw Error('unexpected service role');
const users=[];
for (const token of ['go-good','go-no-email','go-malformed-email','go-invalid','']) users.push(await provider.verifyUserToken(token));
process.stdout.write(JSON.stringify(users));
`

func TestPublishedSupabaseProjectClientsMatchGo(t *testing.T) {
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
		query := r.URL.Query()
		if r.URL.Path != "/rest/v1/profiles" || query.Get("id") != "eq.go-fixture" || r.Header.Get("Authorization") != "Bearer "+r.Header.Get("Apikey") {
			t.Error("Supabase client changed the project, filter, or authentication")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.Header.Get("Apikey") == "go-anonymous" && query.Get("select") == "id,visible":
			_, _ = w.Write([]byte(`[{"id":"go-fixture","visible":true}]`))
		case r.Method == http.MethodPatch && r.Header.Get("Apikey") == "go-service" && strings.Contains(r.Header.Get("Prefer"), "return=representation"):
			var update struct {
				Visible *bool `json:"visible"`
			}
			if json.NewDecoder(r.Body).Decode(&update) != nil || update.Visible == nil || *update.Visible {
				t.Error("the Supabase client changed the update body")
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			_, _ = w.Write([]byte(`[{"id":"go-fixture","visible":false}]`))
		default:
			t.Error("Supabase client used an unexpected method or privilege level")
			w.WriteHeader(http.StatusUnauthorized)
		}
	}))
	defer server.Close()
	provider, err := New(Config{URL: server.URL, AnonKey: "go-anonymous", ServiceRole: "go-service"})
	if err != nil {
		t.Fatal(err)
	}
	service, err := provider.ServiceClient()
	if err != nil {
		t.Fatal(err)
	}
	filter := url.Values{"id": {"eq.go-fixture"}, "select": {"id,visible"}}
	list, err := provider.AnonClient().Do(t.Context(), httpclient.Request{URL: "/rest/v1/profiles", Method: http.MethodGet, Query: filter})
	if err != nil {
		t.Fatal(err)
	}
	changed, err := service.Do(t.Context(), httpclient.Request{URL: "/rest/v1/profiles", Method: http.MethodPatch, Query: filter,
		Header: http.Header{"Prefer": {"return=representation"}}, Body: map[string]bool{"visible": false}})
	if err != nil {
		t.Fatal(err)
	}
	command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", publishedSupabaseREST, server.URL)
	command.Dir = fixture
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	stdout, err := command.Output()
	var goValue, reference any
	wire := append([]byte("["), list.Body...)
	wire = append(wire, ',')
	wire = append(wire, changed.Body...)
	wire = append(wire, ']')
	if err != nil || json.Unmarshal(stdout, &reference) != nil || json.Unmarshal(wire, &goValue) != nil || !reflect.DeepEqual(goValue, reference) || calls.Load() != 4 {
		t.Fatal("Go and the published Supabase client returned different project data")
	}
}

const publishedSupabaseREST = `
import {configureSupabase,getAnonClient,getServiceClient,hasServiceRole} from '@molecule/api-external-auth-supabase';
configureSupabase({url:process.argv[1],anonKey:'go-anonymous'});
const {data: rows,error:listError}=await getAnonClient().from('profiles').select('id,visible').eq('id','go-fixture');
if (hasServiceRole() || listError) throw Error('unexpected anonymous client contract');
configureSupabase({serviceRoleKey:'go-service'});
if (!hasServiceRole()) throw Error('missing service client');
const {data: changed,error:changeError}=await getServiceClient().from('profiles').update({visible:false}).eq('id','go-fixture').select('id,visible');
if (changeError) throw Error('service request failed');
process.stdout.write(JSON.stringify([rows,changed]));
`
