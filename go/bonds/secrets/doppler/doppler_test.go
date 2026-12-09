package doppler_test

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/secrets/doppler"
	"github.com/molecule-dev/molecule/go/core/secrets"
)

func TestDopplerNamesOnlyAvailabilityAndCredentialScope(t *testing.T) {
	const token = "go-synthetic-doppler-token"
	const key = "GO_DOPPLER_TEST_FALLBACK"
	t.Setenv("DOPPLER_TOKEN", token)
	t.Setenv("DOPPLER_FALLBACK_TO_ENV", "off")
	t.Setenv(key, "go-test-fallback")
	var calls atomic.Int32
	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Method != http.MethodGet || r.URL.Path != "/v3/configs/config/secrets/names" || r.Header.Get("Authorization") != "Bearer "+token {
			t.Error("availability made an unexpected request or attempted to download values")
			w.WriteHeader(http.StatusForbidden)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer origin.Close()
	config := doppler.Config{BaseURL: origin.URL + "/v3"}
	withoutToken, err := doppler.New(config)
	if err != nil || !errors.Is(withoutToken.Probe(t.Context()), doppler.ErrToken) || calls.Load() != 0 {
		t.Fatal("ambient token escaped to an alternate service")
	}
	if _, found, err := withoutToken.Get(t.Context(), key); found || !errors.Is(err, doppler.ErrToken) {
		t.Fatal("disabled fallback did not propagate the credential error")
	}
	allow := true
	config.FallbackToEnv = &allow
	withExplicitFallback, err := doppler.New(config)
	if err != nil {
		t.Fatal(err)
	}
	if value, found, err := withExplicitFallback.Get(t.Context(), key); err != nil || !found || value != "go-test-fallback" || calls.Load() != 0 {
		t.Fatal("the explicit fallback policy did not use the environment")
	}
	config.Token = token
	withToken, err := doppler.New(config)
	if err != nil || !withToken.Available(t.Context()) || calls.Load() != 1 {
		t.Fatal("availability did not use the scoped names endpoint")
	}
	data, err := json.Marshal(config)
	if err != nil || strings.Contains(string(data), token) || strings.Contains(fmt.Sprintf("%+v %#v", config, config), token) {
		t.Fatal("Doppler configuration serialization exposed a credential")
	}
	definitions := doppler.SecretDefinitions()
	if len(definitions) != 1 || definitions[0].Key != "DOPPLER_TOKEN" {
		t.Fatal("the service-token declaration is missing")
	}
}

func TestDopplerProtocol(t *testing.T) {
	t.Setenv("GO_DOPPLER_FIXTURE", "go-environment-value")
	t.Setenv("DOPPLER_FALLBACK_TO_ENV", "true")
	var status, downloads, fallbacks atomic.Int32
	status.Store(200)
	var payload atomic.Value
	payload.Store("go-vault-value")
	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer go-fixture" {
			t.Error("request lacked fixture authorization")
		}
		switch r.Method + " " + r.URL.Path {
		case "GET /v3/configs/config/secrets/names":
			if r.URL.Query().Get("project") != "go-project" || r.URL.Query().Get("config") != "go-config" {
				t.Error("name check did not use configured scope")
			}
			w.WriteHeader(int(status.Load()))
		case "GET /v3/configs/config/secrets/download":
			downloads.Add(1)
			if r.URL.Query().Get("format") != "json" {
				t.Error("download omitted JSON format")
			}
			w.WriteHeader(int(status.Load()))
			_ = json.NewEncoder(w).Encode(map[string]string{"GO_DOPPLER_FIXTURE": payload.Load().(string)})
		case "POST /v3/configs/config/secrets":
			var input struct {
				Project string
				Config  string
				Secrets map[string]string
			}
			if json.NewDecoder(r.Body).Decode(&input) != nil || input.Project != "go-project" || input.Config != "go-config" {
				t.Error("update did not use the configured scope")
			}
			payload.Store(input.Secrets["GO_DOPPLER_FIXTURE"])
			w.WriteHeader(204)
		default:
			w.WriteHeader(404)
		}
	}))
	defer origin.Close()
	var nanos atomic.Int64
	p, err := doppler.New(doppler.Config{Token: "go-fixture", BaseURL: origin.URL + "/v3", Project: "go-project", Environment: "go-config",
		TTL: time.Second, Clock: func() time.Time { return time.Unix(1, nanos.Load()) }, ObserveFallback: func(string) { fallbacks.Add(1) }})
	if err != nil || p.Probe(t.Context()) != nil || downloads.Load() != 0 {
		t.Fatal("names-only probe did not authenticate without downloading values")
	}
	read := func(want string) {
		t.Helper()
		value, ok, err := p.Get(t.Context(), "GO_DOPPLER_FIXTURE")
		if err != nil || !ok || value != want {
			t.Fatal("unexpected secret resolution")
		}
	}
	read("go-vault-value")
	read("go-vault-value")
	if downloads.Load() != 1 {
		t.Fatal("cached reads repeated the download")
	}
	if err := p.Set(t.Context(), "GO_DOPPLER_FIXTURE", "go-changed"); err != nil {
		t.Fatal("mutation failed")
	}
	read("go-changed")
	status.Store(503)
	nanos.Add(int64(2 * time.Second))
	read("go-environment-value")
	if fallbacks.Load() != 1 {
		t.Fatal("fallback did not record its safe diagnostic")
	}
	status.Store(403)
	if p.Available(t.Context()) {
		t.Fatal("authorization denial was treated as available")
	}
	status.Store(503)
	if _, ok, err := p.Get(t.Context(), "GO_DOPPLER_FIXTURE"); ok || !errors.Is(err, secrets.ErrDenied) {
		t.Fatal("a denial allowed fallback or stale data")
	}
	status.Store(200)
	read("go-changed")
	if err := p.SyncToEnv(t.Context(), []string{"GO_DOPPLER_FIXTURE"}); err != nil || os.Getenv("GO_DOPPLER_FIXTURE") != "go-changed" {
		t.Fatal("startup sync did not export the bonded value")
	}
	if err := p.Delete(t.Context(), "GO_DOPPLER_FIXTURE"); err != nil {
		t.Fatal("delete did not clear the provider value")
	}
	read("")
}

func TestDopplerRejectsRedirect(t *testing.T) {
	var forwarded atomic.Bool
	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/go-target" {
			forwarded.Store(true)
			return
		}
		http.Redirect(w, r, "/go-target", http.StatusTemporaryRedirect)
	}))
	defer origin.Close()
	p, err := doppler.New(doppler.Config{Token: "go-fixture", BaseURL: origin.URL, DisableEnvironmentFallback: true})
	if err != nil {
		t.Fatal("redirect fixture did not initialize")
	}
	if err := p.Probe(t.Context()); err == nil || forwarded.Load() {
		t.Fatal("probe followed an authorization-bearing redirect")
	}
}

func TestDopplerCredentialLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_SECRET_VENDOR") != "1" || os.Getenv("DOPPLER_TOKEN") == "" {
		t.Skip("Doppler credential verification is opt-in")
	}
	provider, err := doppler.New(doppler.Config{DisableEnvironmentFallback: true})
	if err != nil {
		t.Fatal("Doppler provider could not initialize")
	}
	if err := provider.Probe(t.Context()); err != nil {
		t.Fatalf("Doppler names-only credential verification failed: %v", err)
	}
}

func TestDopplerDenialInvalidatesInFlightRead(t *testing.T) {
	t.Setenv("GO_DOPPLER_FIXTURE", "go-fallback")
	paused, release := make(chan struct{}), make(chan struct{})
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		if calls.Add(1) == 1 {
			close(paused)
			<-release
			_, _ = w.Write([]byte(`{"GO_DOPPLER_FIXTURE":"go-outstanding"}`))
			return
		}
		w.WriteHeader(http.StatusForbidden)
	}))
	defer server.Close()
	p, err := doppler.New(doppler.Config{Token: "go-fixture", BaseURL: server.URL})
	if err != nil {
		t.Fatal("could not initialize concurrent fixture")
	}
	result := make(chan error, 1)
	go func() {
		_, _, err := p.Get(t.Context(), "GO_DOPPLER_FIXTURE")
		result <- err
	}()
	<-paused
	available := p.Available(t.Context())
	close(release)
	if err := <-result; available || !errors.Is(err, secrets.ErrDenied) {
		t.Fatal("an outstanding response bypassed a newer denial")
	}
}
