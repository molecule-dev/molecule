package apple_test

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"math/big"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	jwt "github.com/golang-jwt/jwt/v5"

	"github.com/molecule-dev/molecule/go/bonds/oauth/apple"
	"github.com/molecule-dev/molecule/go/core/oauth"
)

func TestAppleIdentityProtocol(t *testing.T) {
	const redirect = "https://go.invalid/go-form-callback"
	t.Setenv("APP_ORIGIN", redirect)
	t.Setenv("OAUTH_APPLE_CLIENT_SECRET", "")
	signing, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal("could not generate fixture signing key")
	}
	initial, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal("could not generate first fixture identity key")
	}
	rotated, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal("could not generate rotated fixture identity key")
	}
	encoded, err := x509.MarshalPKCS8PrivateKey(signing)
	if err != nil {
		t.Fatal("could not encode fixture signing key")
	}
	var step atomic.Int64
	originTime := time.Date(2026, 12, 7, 9, 0, 0, 0, time.UTC)
	clock := func() time.Time { return originTime.Add(time.Duration(step.Load()) * time.Second) }
	var fetches atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		key, kid := initial, "go-first-key"
		if step.Load() >= 11 {
			key, kid = rotated, "go-rotated-key"
		}
		switch r.Method + " " + r.URL.Path {
		case "GET /auth/keys":
			fetches.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{"keys": []map[string]string{{"kty": "RSA", "alg": "RS256", "use": "sig", "kid": kid,
				"n": base64.RawURLEncoding.EncodeToString(key.N.Bytes()), "e": base64.RawURLEncoding.EncodeToString(big.NewInt(int64(key.E)).Bytes())}}})
		case "POST /auth/token":
			if r.ParseForm() != nil || r.Form.Get("client_id") != "go-service-id" || r.Form.Get("redirect_uri") != "https://go.invalid/go-form-callback" ||
				r.Form.Get("grant_type") != "authorization_code" || r.Form.Has("code_verifier") {
				t.Error("Apple token exchange changed its required form fields")
			}
			secret, err := jwt.Parse(r.Form.Get("client_secret"), func(token *jwt.Token) (any, error) {
				if token.Header["kid"] != "go-client-key" {
					t.Error("Apple client secret omitted its signing key identifier")
				}
				return &signing.PublicKey, nil
			}, jwt.WithValidMethods([]string{"ES256"}), jwt.WithIssuer("go-team"), jwt.WithSubject("go-service-id"),
				jwt.WithAudience("https://appleid.apple.com"), jwt.WithTimeFunc(clock))
			if err != nil || !secret.Valid || secret.Claims.(jwt.MapClaims)["aud"] != "https://appleid.apple.com" {
				t.Error("client secret did not carry the correct signature, audience, and app identity")
			}
			if r.Form.Get("code") == "go-bad-grant" {
				w.WriteHeader(400)
				_, _ = w.Write([]byte(`{"error":"invalid_grant"}`))
				return
			}
			now := clock()
			claims := jwt.MapClaims{"iss": "https://appleid.apple.com", "aud": "go-service-id", "sub": "go-provider-person", "iat": now.Unix(),
				"exp": now.Add(time.Hour).Unix(), "email": "go-identity@example.com", "email_verified": "true"}
			if r.Form.Get("code") == "go-wrong-audience" {
				claims["aud"] = "go-different-app"
			}
			if r.Form.Get("code") == "go-unverified" {
				claims["email_verified"] = "false"
			}
			if r.Form.Get("code") == "go-unknown-key" {
				kid = "go-unknown"
			}
			identity := jwt.NewWithClaims(jwt.SigningMethodRS256, claims)
			identity.Header["kid"] = kid
			value, err := identity.SignedString(key)
			if err != nil {
				t.Error("could not sign fixture identity")
			}
			_ = json.NewEncoder(w).Encode(map[string]string{"id_token": value, "access_token": "go-private-access-token"})
		default:
			t.Error("unexpected Apple fixture endpoint")
			w.WriteHeader(404)
		}
	}))
	defer server.Close()
	config := apple.Config{ClientID: "go-service-id", TeamID: "go-team", KeyID: "go-client-key", Clock: clock,
		PrivateKey:   string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: encoded})),
		AuthorizeURL: server.URL + "/auth/authorize", TokenURL: server.URL + "/auth/token", JWKSURL: server.URL + "/auth/keys"}
	p, err := apple.New(config)
	if err != nil {
		t.Fatal("could not initialize Apple fixture")
	}
	address, err := p.Authorize(oauth.Authorization{State: "go-state", Challenge: "go-challenge"})
	if err != nil || address.Query().Get("response_mode") != "form_post" || address.Query().Get("state") != "go-state" ||
		address.Query().Get("scope") != "name email" || address.Query().Has("code_challenge") || address.Query().Get("redirect_uri") != redirect {
		t.Fatal("Apple authorize request did not use form-post state semantics")
	}
	config.ClientSecret = "go-synthetic-apple-client-secret"
	serialized, err := json.Marshal(config)
	formatted := fmt.Sprintf("%#v %#v", config, p)
	if err != nil || strings.Contains(string(serialized), config.ClientSecret) || strings.Contains(string(serialized), "BEGIN PRIVATE KEY") ||
		strings.Contains(formatted, config.ClientSecret) || strings.Contains(formatted, "BEGIN PRIVATE KEY") {
		t.Fatal("Apple OAuth configuration exposed secret material")
	}
	verify := func(code string) (oauth.User, error) {
		t.Helper()
		return p.Verify(t.Context(), oauth.Exchange{Code: code, Verifier: "go-verifier"})
	}
	for range 2 {
		user, err := verify("go-good")
		if err != nil || user.Subject != "go-provider-person" || user.Email != "go-identity@example.com" || !user.EmailVerified || strings.Contains(user.Username, "access-token") {
			t.Fatal("Apple could not normalize the signed identity and verified mailbox")
		}
	}
	if fetches.Load() != 1 {
		t.Fatal("cached Apple identity keys caused repeated requests")
	}
	if _, err := verify("go-wrong-audience"); !errors.Is(err, apple.ErrIdentity) {
		t.Fatal("identity for another Apple service was accepted")
	}
	if _, err := verify("go-unknown-key"); !errors.Is(err, apple.ErrIdentity) || fetches.Load() != 1 {
		t.Fatal("an unknown key bypassed verification or forced an immediate repeat of the key fetch")
	}
	if user, err := verify("go-unverified"); err != nil || user.EmailVerified {
		t.Fatal("Apple unverified email was elevated to a verified mailbox")
	}
	step.Store(11)
	if _, err := verify("go-good"); err != nil || fetches.Load() != 2 {
		t.Fatal("Apple ID key rotation did not refresh the key set")
	}
	if _, err := verify("go-bad-grant"); !errors.Is(err, oauth.ErrRejected) {
		t.Fatal("Apple invalid grant was not mapped to stable rejection")
	}
}
