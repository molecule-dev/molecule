package oauth_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"testing"

	"github.com/molecule-dev/molecule/go/core/oauth"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestOAuthProviderBindingAndOptionalAuthorization(t *testing.T) {
	ctx := t.Context()
	registry := new(bond.Registry)
	infrastructure := errors.New("go-fixture infrastructure failure")
	verify := oauth.VerifyFunc(func(_ context.Context, exchange oauth.Exchange) (oauth.User, error) {
		switch exchange.Code {
		case "go-valid":
			return oauth.User{Subject: "go-authenticated-subject", Email: "go-fixture@example.test", EmailVerified: true}, nil
		case "go-unavailable":
			return oauth.User{}, infrastructure
		default:
			return oauth.User{}, nil
		}
	})
	if err := oauth.RegisterProvider(registry, "go-verifier-only", verify); err != nil {
		t.Fatal(err)
	}
	if _, found := oauth.GetAuthorizer(registry, "go-verifier-only"); found {
		t.Fatal("authorization was advertised by a verifier-only provider")
	}
	if _, found := oauth.GetVerifier(registry, "go-verifier-only"); !found {
		t.Fatal("the application did not expose the named verifier")
	}
	if _, err := oauth.NewProvider(oauth.ProviderConfig{ServerName: "go-invalid/slash", Verify: verify}); !errors.Is(err, oauth.ErrProvider) {
		t.Fatal("an invalid provider identity was accepted")
	}
	var method oauth.ChallengeMethod
	provider, err := oauth.NewProvider(oauth.ProviderConfig{ServerName: "go-configured", Verify: verify,
		GetAuthorizeURL: func(params oauth.Authorization) (*url.URL, error) {
			method = params.ChallengeMethod
			return &url.URL{Scheme: "https", Host: "go-auth.example.invalid", Path: "/authorize", RawQuery: url.Values{"state": {params.State}}.Encode()}, nil
		}})
	if err != nil || provider.Name() != "go-configured" || oauth.SetProvider(registry, provider.Name(), provider) != nil {
		t.Fatal("could not register a configured OAuth provider")
	}
	authorize, found := oauth.GetAuthorizer(registry, provider.Name())
	if !found {
		t.Fatal("provider's optional authorization callback was not registered")
	}
	address, err := authorize.Authorize(oauth.Authorization{State: "go-state", Challenge: "go-challenge"})
	if err != nil || address == nil || address.Query().Get("state") != "go-state" || method != oauth.S256 {
		t.Fatal("authorization did not retain state and default to SHA-256 proof key")
	}
	if _, err := authorize.Authorize(oauth.Authorization{State: "go-state", Challenge: "go-challenge", ChallengeMethod: oauth.Plain}); err != nil || method != oauth.Plain {
		t.Fatal("an explicit legacy proof key method was discarded")
	}
	bound, _ := oauth.GetVerifier(registry, provider.Name())
	user, err := bound.Verify(ctx, oauth.Exchange{Code: "go-valid"})
	if err != nil || user.Subject != "go-authenticated-subject" || !user.EmailVerified {
		t.Fatal("authenticated identity fields did not survive the provider adapter")
	}
	if _, err := bound.Verify(ctx, oauth.Exchange{Code: "go-rejected"}); !errors.Is(err, oauth.ErrRejected) {
		t.Fatal("a missing upstream identity did not classify as rejection")
	}
	if _, err := bound.Verify(ctx, oauth.Exchange{Code: "go-unavailable"}); !errors.Is(err, infrastructure) {
		t.Fatal("verification confused infrastructure failure with code rejection")
	}
	noInitiator, err := oauth.NewProvider(oauth.ProviderConfig{ServerName: "go-no-initiator", Verify: verify})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := noInitiator.Authorize(oauth.Authorization{State: "go-state"}); !errors.Is(err, oauth.ErrAuthorizationUnavailable) {
		t.Fatal("missing initiation callback did not return its configuration signal")
	}
}

func TestOAuthUserServerAndAuthorizeErrorParity(t *testing.T) {
	ctx := t.Context()
	verify := oauth.VerifyFunc(func(_ context.Context, exchange oauth.Exchange) (oauth.User, error) {
		if exchange.Code == "explicit" {
			return oauth.User{Subject: "sub-2", OAuthServer: "custom-server"}, nil
		}
		return oauth.User{Subject: "sub-1", Email: "user@example.test", EmailVerified: true}, nil
	})

	// 1. User.OAuthServer serializes as "oauthServer" with omitempty.
	emptyJSON, err := json.Marshal(oauth.User{Subject: "sub-1"})
	if err != nil {
		t.Fatal(err)
	}
	var emptyMap map[string]any
	if err := json.Unmarshal(emptyJSON, &emptyMap); err != nil {
		t.Fatal(err)
	}
	if _, present := emptyMap["oauthServer"]; present {
		t.Fatalf("expected empty OAuthServer to be omitted from JSON: %s", emptyJSON)
	}

	populatedJSON, err := json.Marshal(oauth.User{Subject: "sub-1", OAuthServer: "github"})
	if err != nil {
		t.Fatal(err)
	}
	var populatedMap map[string]any
	if err := json.Unmarshal(populatedJSON, &populatedMap); err != nil {
		t.Fatal(err)
	}
	if populatedMap["oauthServer"] != "github" {
		t.Fatalf("expected oauthServer=github in JSON, got %s", populatedJSON)
	}

	// 2. ConfiguredProvider.Verify populates OAuthServer from ServerName when omitted and preserves explicit values.
	provider, err := oauth.NewProvider(oauth.ProviderConfig{ServerName: "github", Verify: verify})
	if err != nil {
		t.Fatal(err)
	}
	user, err := provider.Verify(ctx, oauth.Exchange{Code: "default"})
	if err != nil || user.OAuthServer != "github" {
		t.Fatalf("expected OAuthServer defaulted to github, got user=%+v err=%v", user, err)
	}
	explicitUser, err := provider.Verify(ctx, oauth.Exchange{Code: "explicit"})
	if err != nil || explicitUser.OAuthServer != "custom-server" {
		t.Fatalf("expected explicit OAuthServer preserved, got user=%+v err=%v", explicitUser, err)
	}

	// 3. Unconfigured GetAuthorizeURL (nil) -> ErrAuthorizationNotConfigured (404), backward-compatible with ErrAuthorizationUnavailable.
	statusFor := func(err error) int {
		switch {
		case errors.Is(err, oauth.ErrAuthorizationNotConfigured):
			return http.StatusNotFound
		case errors.Is(err, oauth.ErrAuthorizationUnavailable):
			return http.StatusServiceUnavailable
		default:
			return http.StatusInternalServerError
		}
	}

	_, noBuilderErr := provider.Authorize(oauth.Authorization{State: "state-1"})
	if !errors.Is(noBuilderErr, oauth.ErrAuthorizationNotConfigured) {
		t.Fatalf("expected ErrAuthorizationNotConfigured when GetAuthorizeURL is nil, got %v", noBuilderErr)
	}
	if !errors.Is(noBuilderErr, oauth.ErrAuthorizationUnavailable) {
		t.Fatalf("expected backward compatibility with ErrAuthorizationUnavailable, got %v", noBuilderErr)
	}
	if statusFor(noBuilderErr) != http.StatusNotFound {
		t.Fatalf("expected 404 mapping for unconfigured GetAuthorizeURL, got %d", statusFor(noBuilderErr))
	}

	// 4. Configured GetAuthorizeURL returning nil or empty URL -> ErrAuthorizationUnavailable (503), NOT ErrAuthorizationNotConfigured.
	nilBuilder, err := oauth.NewProvider(oauth.ProviderConfig{
		ServerName:      "github",
		Verify:          verify,
		GetAuthorizeURL: func(oauth.Authorization) (*url.URL, error) { return nil, nil },
	})
	if err != nil {
		t.Fatal(err)
	}
	_, nilURLErr := nilBuilder.Authorize(oauth.Authorization{State: "state-2"})
	if !errors.Is(nilURLErr, oauth.ErrAuthorizationUnavailable) {
		t.Fatalf("expected ErrAuthorizationUnavailable when GetAuthorizeURL returns nil, got %v", nilURLErr)
	}
	if errors.Is(nilURLErr, oauth.ErrAuthorizationNotConfigured) {
		t.Fatalf("nil URL from GetAuthorizeURL must not match ErrAuthorizationNotConfigured: %v", nilURLErr)
	}
	if statusFor(nilURLErr) != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 mapping for nil URL, got %d", statusFor(nilURLErr))
	}

	emptyBuilder, err := oauth.NewProvider(oauth.ProviderConfig{
		ServerName:      "github",
		Verify:          verify,
		GetAuthorizeURL: func(oauth.Authorization) (*url.URL, error) { return &url.URL{}, nil },
	})
	if err != nil {
		t.Fatal(err)
	}
	_, emptyURLErr := emptyBuilder.Authorize(oauth.Authorization{State: "state-3"})
	if !errors.Is(emptyURLErr, oauth.ErrAuthorizationUnavailable) || errors.Is(emptyURLErr, oauth.ErrAuthorizationNotConfigured) {
		t.Fatalf("expected ErrAuthorizationUnavailable (not NotConfigured) for empty URL, got %v", emptyURLErr)
	}
	if statusFor(emptyURLErr) != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 mapping for empty URL, got %d", statusFor(emptyURLErr))
	}
}
