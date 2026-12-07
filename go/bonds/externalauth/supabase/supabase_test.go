package supabase

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/core/externalauth"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestSupabaseExternalAuthContract(t *testing.T) {
	var requests, redirectHits atomic.Int64
	redirect := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		redirectHits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer redirect.Close()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		if r.Method != http.MethodGet || r.URL.Path != "/auth/v1/user" || r.URL.RawQuery != "" ||
			r.Header.Get("Apikey") != "go-public" || r.Header.Get("Accept") != "application/json" {
			t.Error("Supabase verifier did not use the auth endpoint and public key")
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.Header.Get("Authorization") {
		case "Bearer go-live-identity":
			_, _ = w.Write([]byte(`{"id":"go-user-id","email":"go-user@example.invalid","metadata":{"role":"ignored"}}`))
		case "Bearer go-no-email":
			_, _ = w.Write([]byte(`{"id":"go-no-email-user","email":null}`))
		case "Bearer go-expired":
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"id":"go-forged"}`))
		case "Bearer go-limited":
			w.WriteHeader(http.StatusTooManyRequests)
		case "Bearer go-invalid-record":
			_, _ = w.Write([]byte(`{"id":" "}`))
		case "Bearer go-redirect":
			w.Header().Set("Location", redirect.URL)
			w.WriteHeader(http.StatusTemporaryRedirect)
		case "Bearer go-bad-json":
			_, _ = w.Write([]byte(`{"id":`))
		default:
			t.Error("unexpected bearer token reached the Supabase fixture")
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	defer server.Close()
	config := Config{URL: server.URL, AnonKey: "go-public", ServiceRole: "sb_secret_go-fixture"}
	provider, err := New(config)
	if err != nil || !provider.HasServiceRole() {
		t.Fatal("explicit separate service configuration was not recognized")
	}
	if output := fmt.Sprintf("%#v %v", config, provider); strings.Contains(output, config.ServiceRole) || strings.Contains(output, config.AnonKey) {
		t.Fatal("diagnostic output contained Supabase credentials")
	}
	registry := new(bond.Registry)
	ctx := t.Context()
	if _, err := externalauth.VerifyUserToken(ctx, registry, "go-live-identity"); !errors.Is(err, externalauth.ErrUnbonded) {
		t.Fatal("a missing provider did not surface a startup configuration error")
	}
	if err := externalauth.SetProvider(registry, provider); err != nil || !externalauth.HasProvider(registry) {
		t.Fatal("Supabase auth provider did not bond")
	}
	user, err := externalauth.VerifyUserToken(ctx, registry, "go-live-identity")
	if err != nil || user == nil || user.UserID != "go-user-id" || user.Email == nil || *user.Email != "go-user@example.invalid" {
		t.Fatal("provider did not return the verified vendor identity")
	}
	missingEmail, err := provider.VerifyUserToken(ctx, "go-no-email")
	if err != nil || missingEmail == nil || missingEmail.Email != nil {
		t.Fatal("optional email could not be omitted")
	}
	for _, token := range []string{"go-expired", "go-limited", "go-invalid-record", "go-redirect", "go-bad-json", "", "go malformed"} {
		if user, err := provider.VerifyUserToken(ctx, token); user != nil || err != nil {
			t.Fatal("unverified token produced a user or leaked an upstream failure")
		}
	}
	if requests.Load() != 7 || redirectHits.Load() != 0 {
		t.Fatal("redirect or malformed token bypassed local verification guards")
	}
	stopped, cancel := context.WithCancel(ctx)
	cancel()
	if user, err := provider.VerifyUserToken(stopped, "go-live-identity"); user != nil || !errors.Is(err, context.Canceled) {
		t.Fatal("request cancellation lost its Go context error")
	}
}

func TestSupabaseRejectsPrivilegedVerificationKey(t *testing.T) {
	legacyRole := "go-header." + base64.RawURLEncoding.EncodeToString([]byte(`{"role":"service_role"}`)) + ".go-signature"
	for _, key := range []string{"sb_secret_go-fixture", legacyRole} {
		if _, err := New(Config{URL: "http://localhost:1234", AnonKey: key}); err == nil || strings.Contains(err.Error(), key) {
			t.Fatal("a privileged verification credential was accepted or returned in an error")
		}
	}
	if _, err := New(Config{URL: "http://auth.example.invalid", AnonKey: "go-public"}); err == nil {
		t.Fatal("remote verification was allowed over plaintext")
	}
}
