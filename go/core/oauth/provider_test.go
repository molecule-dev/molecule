package oauth_test

import (
	"context"
	"errors"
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
