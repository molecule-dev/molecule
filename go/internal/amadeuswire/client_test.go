package amadeuswire

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestAmadeusCredentialsStayOnConfiguredVendor(t *testing.T) {
	t.Setenv("AMADEUS_CLIENT_ID", "go-ambient-client")
	t.Setenv("AMADEUS_CLIENT_SECRET", "go-ambient-secret")
	t.Setenv("AMADEUS_USE_PRODUCTION", "true")
	var requests atomic.Int32
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		requests.Add(1)
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer other.Close()
	t.Setenv("AMADEUS_BASE_URL", other.URL)
	client, err := New(Config{})
	if err != nil {
		t.Fatal(err)
	}
	_, err = Request[struct{}](t.Context(), client, http.MethodGet, "/go-search", nil, nil)
	var failure *Error
	if !errors.As(err, &failure) || failure.Code != MissingCredentials || requests.Load() != 0 {
		t.Fatal("an endpoint override received the vendor environment credentials")
	}
	sandbox, err := New(Config{UseProduction: new(false)})
	if err != nil || sandbox.config.BaseURL != SandboxURL || sandbox.config.ClientID != "go-ambient-client" || sandbox.config.ClientSecret != "go-ambient-secret" {
		t.Fatal("an explicit sandbox selection lost precedence or the vendor credentials")
	}
	injected, err := New(Config{BaseURL: ProductionURL, Client: client.config.Client})
	if err != nil || injected.config.ClientID != "" || injected.config.ClientSecret != "" {
		t.Fatal("an injected transport received ambient vendor credentials")
	}
	config := Config{BaseURL: "https://example.test/go-redacted-endpoint", ClientID: "go-redacted-client", ClientSecret: "go-redacted-secret"}
	encoded, err := json.Marshal(config)
	if err != nil || strings.Contains(string(encoded), "go-redacted") || strings.Contains(fmt.Sprintf("%v %#v %#v", config, config, sandbox), "go-ambient") ||
		strings.Contains(fmt.Sprintf("%v %#v", config, config), "go-redacted") {
		t.Fatal("Amadeus diagnostics exposed credentials or endpoint details")
	}
	definitions := SecretDefinitions()
	if len(definitions) != 2 || definitions[0].Key != "AMADEUS_CLIENT_ID" || definitions[1].Key != "AMADEUS_CLIENT_SECRET" || definitions[1].HelpURL == "" {
		t.Fatal("the shared Amadeus credential declarations are incomplete")
	}
}

func TestAmadeusCancelledWaiterDoesNotCancelSharedRefresh(t *testing.T) {
	var oauthCalls atomic.Int32
	started := make(chan struct{})
	release := make(chan struct{})
	var released sync.Once
	finish := func() { released.Do(func() { close(release) }) }
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/security/oauth2/token":
			if oauthCalls.Add(1) == 1 {
				close(started)
			}
			if err := r.ParseForm(); err != nil || r.Form.Get("client_id") != "go-client" || r.Form.Get("client_secret") != "go-secret" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			select {
			case <-r.Context().Done():
				return
			case <-release:
			}
			fmt.Fprint(w, `{"access_token":"go-test-token","token_type":"Bearer","expires_in":60}`)
		case "/go-search":
			if r.Header.Get("Authorization") != "Bearer go-test-token" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			fmt.Fprint(w, `{"found":true}`)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	defer finish()
	client, err := New(Config{BaseURL: server.URL, ClientID: "go-client", ClientSecret: "go-secret", Timeout: 5 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	type search struct{ Found bool }
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	first := make(chan error, 1)
	go func() {
		_, err := Request[search](ctx, client, http.MethodGet, "/go-search", nil, nil)
		first <- err
	}()
	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("the first request did not start OAuth")
	}
	cancel()
	select {
	case err := <-first:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("cancelled request returned %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("the cancelled caller waited for the shared refresh")
	}
	finish()
	result, err := Request[search](t.Context(), client, http.MethodGet, "/go-search", nil, nil)
	if err != nil || !result.Found || oauthCalls.Load() != 1 {
		t.Fatal("a later request could not reuse the in-flight OAuth refresh")
	}
}
