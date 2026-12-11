package supabase

import (
	"encoding/json"
	"io"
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

func TestSupabaseConfigurationMatchesPublishedProvider(t *testing.T) {
	for _, name := range []string{"SUPABASE_URL", "VITE_SUPABASE_URL", "SUPABASE_ANON_KEY", "VITE_SUPABASE_ANON_KEY", "VITE_SUPABASE_PUBLISHABLE_KEY", "SUPABASE_SERVICE_ROLE_KEY"} {
		t.Setenv(name, "")
	}
	if _, err := FromEnv(); err == nil || !strings.Contains(err.Error(), "SUPABASE_URL") || !strings.Contains(err.Error(), "SUPABASE_ANON_KEY") {
		t.Fatal("Supabase did not name both missing environment settings")
	}
	project := func(name string, keys ...string) *httptest.Server {
		t.Helper()
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			key := r.Header.Get("Apikey")
			allowed := false
			for _, value := range keys {
				allowed = allowed || key == value
			}
			if !allowed || r.URL.Path != "/rest/v1/settings" || r.Header.Get("Authorization") != "Bearer "+key {
				t.Error("Supabase used a different project or credential scope")
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `[{"id":"`+name+`/`+key+`"}]`)
		}))
		t.Cleanup(server.Close)
		return server
	}
	first := project("go-project-one", "go-publishable", "go-browser")
	second := project("go-project-two", "go-configured", "go-service")
	t.Setenv("VITE_SUPABASE_URL", first.URL)
	if _, err := FromEnv(); err == nil || strings.Contains(err.Error(), "SUPABASE_URL") || !strings.Contains(err.Error(), "SUPABASE_ANON_KEY") {
		t.Fatal("Supabase did not isolate the missing public key")
	}
	t.Setenv("VITE_SUPABASE_PUBLISHABLE_KEY", "go-publishable")
	initial, err := FromEnv()
	if err != nil || initial.HasServiceRole() {
		t.Fatal("a project with only its public key did not configure")
	}
	t.Setenv("VITE_SUPABASE_ANON_KEY", "go-browser")
	browser, err := FromEnv()
	if err != nil {
		t.Fatal("the browser key alias did not configure")
	}
	t.Setenv("SUPABASE_URL", second.URL)
	t.Setenv("SUPABASE_ANON_KEY", "go-configured")
	t.Setenv("SUPABASE_SERVICE_ROLE_KEY", "go-service")
	current, err := FromEnv()
	if err != nil {
		t.Fatal("the server environment did not take precedence")
	}
	admin, err := current.ServiceClient()
	if err != nil {
		t.Fatal("the newly connected service-role key was not available")
	}
	var actual []string
	for _, client := range []*Client{initial.AnonClient(), browser.AnonClient(), current.AnonClient(), admin, initial.AnonClient()} {
		response, err := client.Do(t.Context(), httpclient.Request{Method: http.MethodGet, URL: "/rest/v1/settings"})
		var rows []struct{ ID string }
		if err != nil || json.Unmarshal(response.Body, &rows) != nil || len(rows) != 1 {
			t.Fatal("a Supabase client did not read its project settings")
		}
		actual = append(actual, rows[0].ID)
	}
	if expected := []string{"go-project-one/go-publishable", "go-project-one/go-browser", "go-project-two/go-configured", "go-project-two/go-service", "go-project-one/go-publishable"}; !reflect.DeepEqual(actual, expected) {
		t.Fatal("configuration precedence changed an existing client or chose the wrong settings")
	}
	t.Run("published", func(t *testing.T) {
		fixture := os.Getenv("MOLECULE_TEST_SUPABASE_AUTH_NODE_DIR")
		if fixture == "" {
			t.Skip("requires a pinned published Supabase provider")
		}
		command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", publishedSupabaseConfiguration, first.URL, second.URL)
		command.Dir = fixture
		command.Env = []string{"PATH=" + os.Getenv("PATH")}
		output, err := command.Output()
		var reference []string
		if err != nil || json.Unmarshal(output, &reference) != nil || !reflect.DeepEqual(actual, reference) {
			t.Fatal("Go and the published provider resolved different project credentials")
		}
	})
}

const publishedSupabaseConfiguration = `
import assert from 'node:assert/strict';
import {configureSupabase,getAnonClient,getServiceClient,hasServiceRole,resetSupabase} from '@molecule/api-external-auth-supabase';
assert.throws(getAnonClient, /SUPABASE_URL.*SUPABASE_ANON_KEY/);
process.env.VITE_SUPABASE_URL=process.argv[1];
process.env.VITE_SUPABASE_PUBLISHABLE_KEY='go-publishable';
const initial=getAnonClient();
assert.equal(getAnonClient(),initial);
assert.equal(hasServiceRole(),false);
process.env.VITE_SUPABASE_ANON_KEY='go-browser';
resetSupabase();
const browser=getAnonClient();
configureSupabase({url:process.argv[2],anonKey:'go-configured'});
const current=getAnonClient();
configureSupabase({serviceRoleKey:'go-service'});
assert.equal(hasServiceRole(),true);
const results=[];
for (const client of [initial,browser,current,getServiceClient(),initial]) {
  const {data,error}=await client.from('settings').select('id');
  assert.equal(error,null);
  results.push(data[0].id);
}
process.stdout.write(JSON.stringify(results));
`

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
		case "Bearer go-wrapped-user":
			_, _ = w.Write([]byte(`{"id":42,"user":{"id":"go-wrapped-identity","email":"go-wrapped@example.invalid"}}`))
		case "Bearer go-invalid-wrapped-user":
			_, _ = w.Write([]byte(`{"id":"go-ignored-bare-identity","user":{"id":42}}`))
		case "Bearer go-null-wrapped-user":
			_, _ = w.Write([]byte(`{"id":"go-bare-identity","user":null}`))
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
	for _, token := range []string{"go-good", "go-no-email", "go-malformed-email", "go-wrapped-user", "go-invalid-wrapped-user", "go-null-wrapped-user", "go-invalid", ""} {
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
	if calls.Load() != 14 || got[0] == nil || got[0].UserID != "go-verified-user" || got[1] == nil || got[1].Email != nil ||
		got[2] == nil || got[2].UserID != "go-verified-phone-user" || got[2].Email != nil ||
		got[3] == nil || got[3].UserID != "go-wrapped-identity" || got[4] != nil || got[5] == nil || got[5].UserID != "go-bare-identity" || got[6] != nil || got[7] != nil {
		t.Fatal("the providers did not distinguish verified, anonymous and invalid identities")
	}
}

const publishedSupabaseAuth = `
import {configureSupabase,hasServiceRole,provider} from '@molecule/api-external-auth-supabase';
configureSupabase({url:process.argv[1],anonKey:'go-public-fixture'});
if (hasServiceRole()) throw Error('unexpected service role');
const users=[];
for (const token of ['go-good','go-no-email','go-malformed-email','go-wrapped-user','go-invalid-wrapped-user','go-null-wrapped-user','go-invalid','']) users.push(await provider.verifyUserToken(token));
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
