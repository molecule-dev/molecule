package gitlab_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"reflect"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/oauth/gitlab"
	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/oauth"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/oauthwire"
)

type captureAnalytics struct{ events chan analytics.Event }

func (c captureAnalytics) Track(_ context.Context, event analytics.Event) error {
	c.events <- event
	return nil
}
func (captureAnalytics) Identify(context.Context, analytics.User) error { return nil }
func (captureAnalytics) Page(context.Context, analytics.PageView) error { return nil }

func expectFailureEvent(t *testing.T, events <-chan analytics.Event, want analytics.Properties) {
	t.Helper()
	select {
	case event := <-events:
		if event.Name != "bond.failure" || !reflect.DeepEqual(event.Properties, want) {
			t.Fatalf("unexpected analytics event: got %+v want %+v", event, want)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for analytics event %+v", want)
	}
}

func TestGitLabContractAndFailureTelemetry(t *testing.T) {
	// SecretDefinitions contract.
	defs := gitlab.SecretDefinitions()
	if len(defs) != 2 || defs[0].Key != "OAUTH_GITLAB_CLIENT_ID" || defs[1].Key != "OAUTH_GITLAB_CLIENT_SECRET" ||
		defs[0].Required == nil || !*defs[0].Required || defs[1].Required == nil || !*defs[1].Required ||
		defs[0].HelpURL != "https://gitlab.com/-/user_settings/applications" {
		t.Fatalf("unexpected GitLab secret definitions: %+v", defs)
	}

	// Non-HTTP authorize endpoint is rejected.
	if _, err := gitlab.New(gitlab.Config{ClientID: "id", ClientSecret: "sec", AuthorizeURL: "file:///oauth"}); err == nil {
		t.Fatal("file:// authorize endpoint was accepted")
	}

	var profileCalls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.Method + " " + r.URL.Path {
		case "POST /oauth/token":
			_ = r.ParseForm()
			switch r.Form.Get("code") {
			case "empty-token":
				_, _ = w.Write([]byte(`{"error":"invalid_request"}`))
			case "bad-bearer":
				_ = json.NewEncoder(w).Encode(map[string]string{"access_token": "bad\ntoken"})
			case "invalid-client":
				w.WriteHeader(http.StatusBadRequest)
				_, _ = w.Write([]byte(`{"error":"invalid_client"}`))
			case "invalid-grant":
				w.WriteHeader(http.StatusBadRequest)
				_, _ = w.Write([]byte(`{"error":"invalid_grant"}`))
			default:
				_ = json.NewEncoder(w).Encode(map[string]string{"access_token": r.Form.Get("code")})
			}
		case "GET /api/v4/user":
			profileCalls.Add(1)
			switch r.Header.Get("Authorization") {
			case "Bearer no-email":
				_, _ = w.Write([]byte(`{"id":7,"username":"nomail","email":null,"confirmed_at":"2026-01-01T00:00:00Z"}`))
			case "Bearer feb30":
				_, _ = w.Write([]byte(`{"id":7,"email":"u@example.test","confirmed_at":"2026-02-30T01:00:00Z"}`))
			case "Bearer date-only":
				_, _ = w.Write([]byte(`{"id":7,"email":"u@example.test","confirmed_at":"2020-01-01"}`))
			case "Bearer zero-year":
				_, _ = w.Write([]byte(`{"id":7,"email":"u@example.test","confirmed_at":"0000-01-01T00:00:00Z"}`))
			case "Bearer null-id":
				_, _ = w.Write([]byte(`{"id":null,"username":"nobody"}`))
			default:
				w.WriteHeader(http.StatusUnauthorized)
			}
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()

	events := make(chan analytics.Event, 4)
	registry := &bond.Registry{}
	if err := analytics.SetProvider(registry, captureAnalytics{events: events}); err != nil {
		t.Fatal(err)
	}
	provider, err := gitlab.New(gitlab.Config{
		ClientID:     "go-client",
		ClientSecret: "go-secret",
		AuthorizeURL: server.URL + "/oauth/authorize",
		TokenURL:     server.URL + "/oauth/token",
		ProfileURL:   server.URL + "/api/v4/user",
		Registry:     registry,
	})
	if err != nil {
		t.Fatal(err)
	}

	// Authorize omits redirect_uri when absent and rejects blank state.
	authURL, err := provider.Authorize(oauth.Authorization{State: "go-state", Challenge: "go-challenge"})
	if err != nil {
		t.Fatalf("Authorize failed: %v", err)
	}
	q := authURL.Query()
	if q.Get("client_id") != "go-client" || q.Get("response_type") != "code" || q.Get("scope") != "read_user" ||
		q.Get("state") != "go-state" || q.Get("code_challenge") != "go-challenge" || q.Get("code_challenge_method") != "S256" ||
		q.Has("redirect_uri") {
		t.Fatalf("unexpected authorize URL query: %s", authURL)
	}
	if _, err := provider.Authorize(oauth.Authorization{State: "   ", Challenge: "go-challenge"}); !errors.Is(err, oauthwire.ErrConfiguration) {
		t.Fatalf("blank state should fail with ErrConfiguration, got %v", err)
	}

	// 200 without access_token (even with error=invalid_request) returns ErrRejected without calling profile endpoint.
	before := profileCalls.Load()
	if _, err := provider.Verify(t.Context(), oauth.Exchange{Code: "empty-token", Verifier: "v"}); !errors.Is(err, oauth.ErrRejected) || profileCalls.Load() != before {
		t.Fatalf("empty access_token mismatch: err=%v profileCalls=%d", err, profileCalls.Load())
	}
	expectFailureEvent(t, events, analytics.Properties{"bond": "oauth-gitlab", "operation": "exchangeCodeForTokens", "errorName": "OAuthGrantRejected"})

	// Invalid bearer token (newline) fails before calling profile endpoint and records OAuthResponseError.
	if _, err := provider.Verify(t.Context(), oauth.Exchange{Code: "bad-bearer", Verifier: "v"}); !errors.Is(err, oauthwire.ErrUpstream) || profileCalls.Load() != before {
		t.Fatalf("invalid bearer token mismatch: err=%v profileCalls=%d", err, profileCalls.Load())
	}
	expectFailureEvent(t, events, analytics.Properties{"bond": "oauth-gitlab", "operation": "exchangeCodeForTokens", "errorName": "OAuthResponseError"})

	// 400 invalid_client is ErrUpstream (NOT ErrRejected) with OAuthTransportError; 400 invalid_grant is ErrRejected with OAuthGrantRejected.
	if _, err := provider.Verify(t.Context(), oauth.Exchange{Code: "invalid-client", Verifier: "v"}); !errors.Is(err, oauthwire.ErrUpstream) || errors.Is(err, oauth.ErrRejected) {
		t.Fatalf("invalid_client misclassified: %v", err)
	}
	expectFailureEvent(t, events, analytics.Properties{"bond": "oauth-gitlab", "operation": "exchangeCodeForTokens", "errorName": "OAuthTransportError"})

	analytics.ResetBondFailureThrottleForTests(registry)
	if _, err := provider.Verify(t.Context(), oauth.Exchange{Code: "invalid-grant", Verifier: "v"}); !errors.Is(err, oauth.ErrRejected) {
		t.Fatalf("invalid_grant misclassified: %v", err)
	}
	expectFailureEvent(t, events, analytics.Properties{"bond": "oauth-gitlab", "operation": "exchangeCodeForTokens", "errorName": "OAuthGrantRejected"})

	// Profile edge cases: null email, calendar-impossible date, date-only, year 0000 all yield EmailVerified=false; null id fails.
	noEmail, err := provider.Verify(t.Context(), oauth.Exchange{Code: "no-email", Verifier: "v"})
	if err != nil || noEmail.Email != "" || noEmail.EmailVerified || noEmail.Username != "nomail@gitlab" {
		t.Fatalf("null email profile mismatch: %+v %v", noEmail, err)
	}
	for _, code := range []string{"feb30", "date-only", "zero-year"} {
		user, err := provider.Verify(t.Context(), oauth.Exchange{Code: code, Verifier: "v"})
		if err != nil || user.EmailVerified || user.Username != "7@gitlab" {
			t.Fatalf("confirmed_at case %q should not be verified: %+v %v", code, user, err)
		}
	}
	if _, err := provider.Verify(t.Context(), oauth.Exchange{Code: "null-id", Verifier: "v"}); !errors.Is(err, oauthwire.ErrUpstream) {
		t.Fatalf("null profile id should fail with ErrUpstream, got %v", err)
	}
	expectFailureEvent(t, events, analytics.Properties{"bond": "oauth-gitlab", "operation": "getUserInfo", "errorName": "OAuthResponseError"})
}
