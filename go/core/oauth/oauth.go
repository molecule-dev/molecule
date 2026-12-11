// Package oauth defines provider-neutral OAuth authorization and code exchange.
package oauth

import (
	"context"
	"errors"
	"net/url"
)

const Category = "oauth"

// ErrRejected identifies a code the provider affirmatively rejected.
var ErrRejected = errors.New("oauth: authorization code rejected")

type authorizationNotConfiguredError struct{}

func (authorizationNotConfiguredError) Error() string {
	return "oauth: this provider has no authorization URL builder"
}

func (authorizationNotConfiguredError) Unwrap() error {
	return ErrAuthorizationUnavailable
}

// ErrAuthorizationNotConfigured identifies a provider that defines no
// GetAuthorizeURL builder (HTTP 404). It unwraps to ErrAuthorizationUnavailable
// for backward compatibility with callers checking only that sentinel.
var ErrAuthorizationNotConfigured error = authorizationNotConfiguredError{}

// ErrAuthorizationUnavailable identifies a provider whose GetAuthorizeURL
// builder returned an empty or nil URL (HTTP 503).
var ErrAuthorizationUnavailable = errors.New("oauth: authorization URL is unavailable")

type ChallengeMethod string

const (
	S256  ChallengeMethod = "S256"
	Plain ChallengeMethod = "plain"
)

// Authorization binds the provider redirect to an initiating browser session.
type Authorization struct {
	State           string
	Challenge       string
	ChallengeMethod ChallengeMethod
	RedirectURI     string
}

// Exchange contains the server-validated authorization and PKCE verifier.
type Exchange struct {
	Code        string
	Verifier    string
	RedirectURI string
}

// User is the verified provider identity. EmailVerified is true only when
// the provider explicitly attests to ownership of the supplied email address.
type User struct {
	Subject       string
	Username      string
	Name          string
	Bio           string
	Avatar        string
	Email         string
	EmailVerified bool
	OAuthServer   string      `json:"oauthServer,omitempty"`
	ProfileData   ProfileData `json:"-"`
}

// Provider builds an authorization URL and exchanges its code. Providers
// supporting PKCE use S256. Returned identities exclude access tokens and
// use an authenticated provider subject.
type Authorizer interface {
	Authorize(Authorization) (*url.URL, error)
}

// FormPostAuthorizer returns its authorization code in a browser form POST.
type FormPostAuthorizer interface {
	Authorizer
	UsesFormPost() bool
}

type Verifier interface {
	Verify(context.Context, Exchange) (User, error)
}

type Provider interface {
	Authorizer
	Verifier
}
