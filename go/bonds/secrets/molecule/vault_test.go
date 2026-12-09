package molecule_test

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

	"github.com/molecule-dev/molecule/go/bonds/secrets/molecule"
	"github.com/molecule-dev/molecule/go/core/secrets"
)

func TestMoleculeVaultBindsAmbientCredentialToAppAndEndpoint(t *testing.T) {
	const token = "go-synthetic-vault-token"
	const appID = "go-fixture-app"
	const key = "GO_VAULT_SCOPED_FIXTURE"
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Method != http.MethodGet || r.URL.Path != "/v1/vault/secrets" || r.URL.Query().Get("keys") != key ||
			r.Header.Get("Authorization") != "Bearer "+token || r.Header.Get("X-Molecule-App-Id") != appID {
			t.Error("scoped vault received an unexpected request")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]string{key: "go-synthetic-value"})
	}))
	defer server.Close()
	t.Setenv("MOLECULE_VAULT_TOKEN", token)
	t.Setenv("MOLECULE_APP_ID", appID)
	t.Setenv("MOLECULE_VAULT_URL", server.URL+"/v1/vault")
	configured, err := molecule.New(molecule.Config{DisableEnvironmentFallback: true})
	if err != nil {
		t.Fatal(err)
	}
	if value, found, err := configured.Get(t.Context(), key); err != nil || !found || value != "go-synthetic-value" {
		t.Fatal("environment bindings did not authorize their own app and vault")
	}
	for _, config := range []molecule.Config{
		{BaseURL: server.URL + "/go-alternate-vault", DisableEnvironmentFallback: true},
		{AppID: "go-other-app", DisableEnvironmentFallback: true},
	} {
		provider, err := molecule.New(config)
		if err != nil {
			t.Fatal(err)
		}
		if _, found, err := provider.Get(t.Context(), key); found || !errors.Is(err, molecule.ErrToken) || calls.Load() != 1 {
			t.Fatal("the ambient vault credential escaped its app or endpoint")
		}
	}
	config := molecule.Config{Token: token, AppID: appID}
	data, err := json.Marshal(config)
	if err != nil || strings.Contains(string(data), token) || strings.Contains(string(data), appID) ||
		strings.Contains(fmt.Sprintf("%+v %#v %+v %#v", config, config, configured, configured), token) {
		t.Fatal("vault diagnostics exposed an app credential")
	}
	if len(molecule.SecretDefinitions()) != 3 {
		t.Fatal("vault secret declarations are incomplete")
	}
}

func TestMoleculeVaultProtocol(t *testing.T) {
	t.Setenv("GO_VAULT_UNCACHED_FIXTURE", "go-environment-fallback")
	t.Setenv("GO_VAULT_OTHER_FIXTURE", "")
	var status, reads atomic.Int32
	var first atomic.Value
	first.Store("go-vault-original")
	status.Store(200)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer go-fixture" || r.Header.Get("X-Molecule-App-Id") != "go-app" {
			t.Error("vault provider escaped its fixture credential or app binding")
		}
		switch r.Method + " " + r.URL.Path {
		case "GET /v1/vault/secrets":
			reads.Add(1)
			requests := strings.Split(r.URL.Query().Get("keys"), ",")
			if len(requests) == 0 || requests[0] == "" {
				t.Error("vault requested an unbounded config dump")
			}
			w.WriteHeader(int(status.Load()))
			values := map[string]string{"GO_UNREQUESTED_DATA": "go-do-not-cache"}
			for _, key := range requests {
				switch key {
				case "GO_VAULT_FIRST_FIXTURE":
					if value := first.Load().(string); value != "" {
						values[key] = value
					}
				case "GO_VAULT_OTHER_FIXTURE":
					values[key] = "go-vault-other"
				case "GO_UNREQUESTED_DATA":
					values[key] = "go-requested-value"
				}
			}
			_ = json.NewEncoder(w).Encode(values)
		case "PUT /v1/vault/secrets/GO_VAULT_FIRST_FIXTURE":
			var input struct{ Value string }
			if json.NewDecoder(r.Body).Decode(&input) != nil {
				t.Error("vault update body could not be decoded")
			}
			first.Store(input.Value)
			w.WriteHeader(204)
		case "DELETE /v1/vault/secrets/GO_VAULT_FIRST_FIXTURE":
			first.Store("")
			w.WriteHeader(204)
		default:
			t.Error("unexpected vault request")
			w.WriteHeader(404)
		}
	}))
	defer server.Close()
	var sec atomic.Int64
	var stale, environment atomic.Int32
	p, err := molecule.New(molecule.Config{Token: "go-fixture", BaseURL: server.URL + "/v1/vault", AppID: "go-app", TTL: time.Second,
		Clock: func() time.Time { return time.Unix(sec.Load(), 0) }, ObserveFallback: func(source string) {
			if source == "stale cache" {
				stale.Add(1)
			} else if source == "environment" {
				environment.Add(1)
			}
		}})
	if err != nil {
		t.Fatal("could not initialize vault fixture")
	}
	get := func(key string, expected string) {
		t.Helper()
		value, ok, err := p.Get(t.Context(), key)
		if err != nil || !ok || value != expected {
			t.Fatal("vault returned a different value than the requested source")
		}
	}
	if !p.Available(t.Context()) {
		t.Fatal("vault reachability probe failed")
	}
	get("GO_VAULT_FIRST_FIXTURE", "go-vault-original")
	get("GO_VAULT_FIRST_FIXTURE", "go-vault-original")
	get("GO_UNREQUESTED_DATA", "go-requested-value")
	if reads.Load() != 3 {
		t.Fatal("vault did not scope cache entries to the keys actually requested")
	}
	for range 2 {
		if _, present, err := p.Get(t.Context(), "GO_VAULT_ABSENT_FIXTURE"); err != nil || present {
			t.Fatal("vault made a known-absent key present")
		}
	}
	if reads.Load() != 4 {
		t.Fatal("vault did not cache known-absent results")
	}
	status.Store(503)
	sec.Store(2)
	get("GO_VAULT_FIRST_FIXTURE", "go-vault-original")
	get("GO_VAULT_UNCACHED_FIXTURE", "go-environment-fallback")
	if stale.Load() != 1 || environment.Load() != 1 {
		t.Fatal("vault fallback telemetry did not distinguish the source")
	}
	status.Store(403)
	if p.Available(t.Context()) {
		t.Fatal("vault availability masked explicit authorization denial")
	}
	status.Store(503)
	if _, ok, err := p.Get(t.Context(), "GO_VAULT_UNCACHED_FIXTURE"); ok || !errors.Is(err, secrets.ErrDenied) {
		t.Fatal("vault denial allowed a later fallback")
	}
	status.Store(200)
	get("GO_VAULT_FIRST_FIXTURE", "go-vault-original")
	if err := p.Set(t.Context(), "GO_VAULT_FIRST_FIXTURE", "go-vault-changed"); err != nil {
		t.Fatal("could not update the vault fixture")
	}
	get("GO_VAULT_FIRST_FIXTURE", "go-vault-changed")
	if err := p.SyncToEnv(t.Context(), []string{"GO_VAULT_OTHER_FIXTURE"}); err != nil || os.Getenv("GO_VAULT_OTHER_FIXTURE") != "go-vault-other" {
		t.Fatal("vault startup sync did not export the scoped binding")
	}
	if err := p.Delete(t.Context(), "GO_VAULT_FIRST_FIXTURE"); err != nil {
		t.Fatal("could not delete vault fixture key")
	}
	if _, ok, err := p.Get(t.Context(), "GO_VAULT_FIRST_FIXTURE"); ok || err != nil {
		t.Fatal("vault delete did not invalidate its cache")
	}
}

func TestMoleculeVaultAvailabilityLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_SECRET_VENDOR") != "1" || os.Getenv("MOLECULE_VAULT_TOKEN") == "" {
		t.Skip("managed Molecule vault verification requires its app token")
	}
	p, err := molecule.New(molecule.Config{DisableEnvironmentFallback: true, DisableStale: true})
	if err != nil || !p.Available(t.Context()) {
		t.Fatal("managed vault credential could not authorize a scoped read")
	}
}

func TestMoleculeVaultRetriesAReadOvertakenByUpdate(t *testing.T) {
	paused, released := make(chan struct{}), make(chan struct{})
	var reads atomic.Int32
	var changed atomic.Bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPut {
			changed.Store(true)
			w.WriteHeader(204)
			return
		}
		value := "go-vault-original"
		if reads.Add(1) == 1 {
			close(paused)
			<-released
		} else if changed.Load() {
			value = "go-vault-updated"
		}
		_ = json.NewEncoder(w).Encode(map[string]string{"GO_VAULT_RACING_FIXTURE": value})
	}))
	defer server.Close()
	p, err := molecule.New(molecule.Config{Token: "go-fixture", BaseURL: server.URL, DisableEnvironmentFallback: true})
	if err != nil {
		t.Fatal("could not initialize concurrent vault fixture")
	}
	type outcome struct {
		value string
		err   error
	}
	result := make(chan outcome, 1)
	go func() {
		value, _, err := p.Get(t.Context(), "GO_VAULT_RACING_FIXTURE")
		result <- outcome{value, err}
	}()
	<-paused
	err = p.Set(t.Context(), "GO_VAULT_RACING_FIXTURE", "go-vault-updated")
	close(released)
	if value := <-result; err != nil || value.err != nil || value.value != "go-vault-updated" || reads.Load() != 2 {
		t.Fatal("an in-flight vault read returned data from before a completed write")
	}
}
