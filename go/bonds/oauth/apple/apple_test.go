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
			jwk := map[string]string{"kty": "RSA", "kid": kid, "n": base64.RawURLEncoding.EncodeToString(key.N.Bytes()),
				"e": base64.RawURLEncoding.EncodeToString(big.NewInt(int64(key.E)).Bytes())}
			if step.Load() < 11 {
				jwk["alg"], jwk["use"] = "RS256", "sig"
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"keys": []map[string]string{jwk}})
		case "POST /auth/token":
			if r.ParseForm() != nil || r.Form.Get("client_id") != "go-service-id" || r.Form.Has("code_verifier") {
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
			if r.Form.Get("grant_type") == "refresh_token" {
				if r.Form.Has("code") || r.Form.Has("redirect_uri") {
					t.Error("Apple refresh carried unrelated code-exchange fields")
				}
				switch r.Form.Get("refresh_token") {
				case "go-refresh":
					_, _ = w.Write([]byte(`{"access_token":"go-private-refreshed-access","expires_in":3600,"token_type":"Bearer"}`))
				case "go-empty-access":
					_, _ = w.Write([]byte(`{"token_type":"Bearer"}`))
				default:
					w.WriteHeader(400)
					_, _ = w.Write([]byte(`{"error":"invalid_grant","error_description":"go-grant-description"}`))
				}
				return
			}
			if r.Form.Get("redirect_uri") != redirect || r.Form.Get("grant_type") != "authorization_code" || r.Form.Has("refresh_token") {
				t.Error("Apple token exchange changed its required form fields")
			}
			if r.Form.Get("code") == "go-bad-grant" {
				w.WriteHeader(400)
				_, _ = w.Write([]byte(`{"error":"invalid_grant"}`))
				return
			}
			if r.Form.Get("code") == "go-missing-identity" {
				_, _ = w.Write([]byte(`{"access_token":"go-private-access-token"}`))
				return
			}
			now := clock()
			claims := jwt.MapClaims{"iss": "https://appleid.apple.com", "aud": "go-service-id", "sub": "go-provider-person", "iat": now.Unix(),
				"exp": now.Add(time.Hour).Unix(), "email": "go-identity@example.com", "email_verified": "true", "is_private_email": true,
				"real_user_status": 2, "nonce": "go-one-use-identity-nonce", "access_token": "go-private-claim-token"}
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
			_ = json.NewEncoder(w).Encode(map[string]any{"id_token": value, "access_token": "go-private-access-token",
				"refresh_token": "go-private-refresh-token", "expires_in": 3600, "token_type": "Bearer"})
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
		var profile map[string]any
		if json.Unmarshal([]byte(user.ProfileData.JSON()), &profile) != nil || profile["aud"] != "go-service-id" ||
			profile["sub"] != user.Subject || profile["email_verified"] != "true" || profile["is_private_email"] != true ||
			profile["real_user_status"] != float64(2) || profile["nonce"] != nil || profile["access_token"] != nil {
			t.Fatal("Apple did not retain only the authenticated profile fields")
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
	issued, err := p.ExchangeCode(t.Context(), "go-good", "")
	if err != nil || issued.AccessToken != "go-private-access-token" || issued.IDToken == "" || issued.RefreshToken != "go-private-refresh-token" || issued.ExpiresIn != 3600 || issued.TokenType != "Bearer" {
		t.Fatal("Apple code exchange did not expose the issued token response")
	}
	if _, err := p.ExchangeCode(t.Context(), "go-missing-identity", ""); err == nil {
		t.Fatal("Apple code exchange accepted a response without an identity token")
	}
	refreshed, err := p.RefreshAccessToken(t.Context(), "go-refresh")
	if err != nil || refreshed.AccessToken != "go-private-refreshed-access" || refreshed.IDToken != "" || refreshed.RefreshToken != "" || refreshed.ExpiresIn != 3600 {
		t.Fatal("Apple refresh incorrectly required an identity token or discarded the access token")
	}
	if _, err := p.RefreshAccessToken(t.Context(), "go-empty-access"); err == nil {
		t.Fatal("Apple refresh accepted a response without an access token")
	}
	if _, err := p.RefreshAccessToken(t.Context(), "go-bad-refresh"); !errors.Is(err, oauth.ErrRejected) || strings.Contains(err.Error(), "go-grant-description") {
		t.Fatal("Apple refresh did not sanitize and type the vendor rejection")
	}
	raw, err := json.Marshal(issued)
	if err != nil || strings.Contains(string(raw), "go-private") || strings.Contains(fmt.Sprintf("%+v %#v", issued, issued), "go-private") || strings.Contains(string(raw), issued.IDToken) {
		t.Fatal("Apple tokens were exposed by JSON encoding or formatting")
	}
}

func TestAppleClientSecretLifetimeAndCredentialScope(t *testing.T) {
	const privateMarker = "go-synthetic-private-material"
	t.Setenv("OAUTH_APPLE_CLIENT_ID", "go-deployed-client")
	t.Setenv("OAUTH_APPLE_CLIENT_SECRET", "go-synthetic-ambient-secret")
	for _, key := range []string{"OAUTH_APPLE_AUTHORIZE_URL", "OAUTH_APPLE_TOKEN_URL", "OAUTH_APPLE_JWKS_URL", "OAUTH_APPLE_TEAM_ID", "OAUTH_APPLE_KEY_ID", "OAUTH_APPLE_PRIVATE_KEY"} {
		t.Setenv(key, "")
	}
	if p, err := apple.New(apple.Config{}); err != nil || p == nil {
		t.Fatal("Apple defaults did not accept the configured deployment credential")
	}
	if p, err := apple.New(apple.Config{TokenURL: "https://example.invalid/auth/token"}); err == nil || p != nil {
		t.Fatal("Apple ambient credentials were available on an explicit external override")
	}
	if p, err := apple.New(apple.Config{ClientID: "go-another-client"}); err == nil || p != nil {
		t.Fatal("Apple ambient credentials were available to a different client identity")
	}
	if _, err := apple.CreateClientSecret("go-team", "go-client", "go-key", privateMarker, 0); err == nil || strings.Contains(err.Error(), privateMarker) {
		t.Fatal("Apple emitted an unsanitized key parsing error")
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	private := strings.ReplaceAll(string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: encoded})), "\n", `\n`)
	for _, lifetime := range []time.Duration{0, 123 * time.Second, apple.MaxClientSecretLifetime} {
		secret, err := apple.CreateClientSecret("go-team", "go-client", "go-key", private, lifetime)
		if err != nil {
			t.Fatal(err)
		}
		claims := &jwt.RegisteredClaims{}
		parsed, err := jwt.ParseWithClaims(secret, claims, func(*jwt.Token) (any, error) { return &key.PublicKey, nil }, jwt.WithValidMethods([]string{"ES256"}))
		if err != nil || !parsed.Valid || claims.IssuedAt == nil || claims.ExpiresAt == nil {
			t.Fatal("Apple client credential did not carry valid timing claims")
		}
		if lifetime == 0 {
			lifetime = apple.DefaultClientSecretLifetime
		}
		if claims.ExpiresAt.Sub(claims.IssuedAt.Time) != lifetime || claims.Subject != "go-client" || claims.Issuer != "go-team" || parsed.Header["kid"] != "go-key" ||
			len(claims.Audience) != 1 || claims.Audience[0] != "https://appleid.apple.com" {
			t.Fatal("Apple client credential changed its claims or lifetime")
		}
	}
	if _, err := apple.CreateClientSecret("go-team", "go-client", "go-key", private, apple.MaxClientSecretLifetime+time.Second); err == nil {
		t.Fatal("Apple client secret accepted a validity above the vendor maximum")
	}
}

func TestAppleOAuthParityAuthorizeURLAndVerifyIDToken(t *testing.T) {
	if apple.ServerName != "apple" || apple.Issuer != "https://appleid.apple.com" || apple.DefaultScope != "name email" ||
		apple.DefaultAuthorizeURL != "https://appleid.apple.com/auth/authorize" ||
		apple.DefaultTokenURL != "https://appleid.apple.com/auth/token" ||
		apple.DefaultJWKSURL != "https://appleid.apple.com/auth/keys" ||
		apple.JWKSCacheTTL != time.Hour {
		t.Fatal("Apple OAuth exported constants diverged from the canonical contract")
	}

	rsaKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	validJWK := apple.JWK{
		Kty: "RSA",
		Kid: "go-parity-kid",
		Use: "sig",
		Alg: "RS256",
		N:   base64.RawURLEncoding.EncodeToString(rsaKey.N.Bytes()),
		E:   base64.RawURLEncoding.EncodeToString(big.NewInt(int64(rsaKey.E)).Bytes()),
	}
	pemText, err := validJWK.PEM()
	if err != nil || !strings.HasPrefix(pemText, "-----BEGIN PUBLIC KEY-----") {
		t.Fatalf("valid JWK.PEM() failed: %v", err)
	}
	encJWK := validJWK
	encJWK.Use = "enc"
	if _, err := encJWK.PEM(); !errors.Is(err, apple.ErrIdentity) {
		t.Fatalf("encryption JWK should be rejected, got %v", err)
	}

	now := time.Date(2026, 12, 11, 12, 0, 0, 0, time.UTC)
	var jwksFetches atomic.Int32
	var serveEncKey atomic.Bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method + " " + r.URL.Path {
		case "GET /auth/keys":
			jwksFetches.Add(1)
			k := validJWK
			if serveEncKey.Load() {
				k.Use = "enc"
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"keys": []apple.JWK{k}})
		case "POST /auth/token":
			_ = r.ParseForm()
			switch r.Form.Get("code") {
			case "go-invalid-client":
				w.WriteHeader(http.StatusBadRequest)
				_, _ = w.Write([]byte(`{"error":"invalid_client"}`))
			case "go-500-invalid-grant":
				w.WriteHeader(http.StatusInternalServerError)
				_, _ = w.Write([]byte(`{"error":"invalid_grant"}`))
			case "go-no-email":
				tok := jwt.NewWithClaims(jwt.SigningMethodRS256, jwt.MapClaims{
					"iss":            apple.Issuer,
					"aud":            "go-parity-client",
					"sub":            "001234.apple.user",
					"iat":            now.Unix(),
					"exp":            now.Add(10 * time.Minute).Unix(),
					"email_verified": "true",
				})
				tok.Header["kid"] = validJWK.Kid
				signed, _ := tok.SignedString(rsaKey)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"access_token": "go-access",
					"id_token":     signed,
					"expires_in":   3600,
					"token_type":   "Bearer",
				})
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()

	p, err := apple.New(apple.Config{
		ClientID:     "go-parity-client",
		ClientSecret: "go-synthetic-client-secret",
		AuthorizeURL: server.URL + "/auth/authorize",
		TokenURL:     server.URL + "/auth/token",
		JWKSURL:      server.URL + "/auth/keys",
		RedirectURI:  "https://go.invalid/callback",
		Clock:        func() time.Time { return now },
	})
	if err != nil {
		t.Fatal(err)
	}

	// AuthorizationURL defaults & options parity with TS getAuthorizationUrl.
	u, err := p.AuthorizationURL(apple.AuthorizationOptions{
		State:       "xyz",
		RedirectURI: "https://app.example.com/auth/apple/callback",
	})
	if err != nil {
		t.Fatalf("AuthorizationURL default failed: %v", err)
	}
	if q := u.Query(); q.Get("client_id") != "go-parity-client" ||
		q.Get("redirect_uri") != "https://app.example.com/auth/apple/callback" ||
		q.Get("response_type") != "code id_token" ||
		q.Get("response_mode") != "form_post" ||
		q.Get("scope") != "name email" ||
		q.Get("state") != "xyz" ||
		q.Has("nonce") {
		t.Fatalf("unexpected default AuthorizationURL query: %s", u.RawQuery)
	}

	uQuery, err := p.AuthorizationURL(apple.AuthorizationOptions{
		State:       "s",
		RedirectURI: "https://app.example.com/cb",
		Scope:       "openid",
	})
	if err != nil || uQuery.Query().Get("response_mode") != "query" {
		t.Fatalf("expected query response_mode for non-name/email scope, got %v %v", uQuery, err)
	}

	uFrag, err := p.AuthorizationURL(apple.AuthorizationOptions{
		State:        "s",
		RedirectURI:  "https://app.example.com/cb",
		ResponseMode: "fragment",
		Nonce:        "n-0S6_WzA2Mj",
	})
	if err != nil || uFrag.Query().Get("response_mode") != "fragment" || uFrag.Query().Get("nonce") != "n-0S6_WzA2Mj" {
		t.Fatalf("expected explicit fragment mode and nonce, got %v %v", uFrag, err)
	}

	for _, bad := range []apple.AuthorizationOptions{
		{State: "  ", RedirectURI: "https://app.example.com/cb"},
		{State: "s", RedirectURI: ""},
		{State: "s", RedirectURI: "https://app.example.com/cb", ResponseMode: "invalid"},
	} {
		if _, err := p.AuthorizationURL(bad); err == nil {
			t.Fatalf("expected AuthorizationURL to reject %+v", bad)
		}
	}

	// VerifyIDToken and GetUserInfo parity with TS verifyIdToken / getUserInfo.
	signID := func(claims jwt.MapClaims) string {
		tok := jwt.NewWithClaims(jwt.SigningMethodRS256, claims)
		tok.Header["kid"] = validJWK.Kid
		signed, signErr := tok.SignedString(rsaKey)
		if signErr != nil {
			t.Fatal(signErr)
		}
		return signed
	}

	validToken := signID(jwt.MapClaims{
		"iss":              apple.Issuer,
		"aud":              "go-parity-client",
		"sub":              "001234.apple.user",
		"iat":              now.Unix(),
		"exp":              now.Add(10 * time.Minute).Unix(),
		"nonce":            "nonce-abc",
		"nonce_supported":  true,
		"email":            "tester@privaterelay.appleid.com",
		"email_verified":   true,
		"is_private_email": "true",
		"real_user_status": 2,
	})
	claims, err := p.VerifyIDToken(t.Context(), validToken)
	if err != nil {
		t.Fatalf("VerifyIDToken failed: %v", err)
	}
	if claims.Issuer != apple.Issuer || claims.Audience != "go-parity-client" ||
		claims.Subject != "001234.apple.user" || claims.Nonce != "nonce-abc" ||
		claims.NonceSupported == nil || !*claims.NonceSupported ||
		claims.Email != "tester@privaterelay.appleid.com" || !claims.EmailVerified ||
		!claims.PrivateEmail || claims.RealUserStatus == nil || *claims.RealUserStatus != 2 {
		t.Fatalf("unexpected IDTokenClaims: %+v", claims)
	}
	userInfo, err := p.GetUserInfo(t.Context(), validToken)
	if err != nil || userInfo.Subject != claims.Subject || userInfo.Email != claims.Email {
		t.Fatalf("GetUserInfo mismatch: %+v, err=%v", userInfo, err)
	}

	// Reject HS256 alg confusion, expired token, missing exp/iat, wrong issuer, multi-audience.
	hsForged := jwt.NewWithClaims(jwt.SigningMethodHS256, jwt.MapClaims{
		"iss": apple.Issuer, "aud": "go-parity-client", "sub": "u1",
		"iat": now.Unix(), "exp": now.Add(10 * time.Minute).Unix(),
	})
	hsForged.Header["kid"] = validJWK.Kid
	hsStr, _ := hsForged.SignedString([]byte("attacker-key"))
	for name, badToken := range map[string]string{
		"empty":       "",
		"hs256":       hsStr,
		"wrong_iss":   signID(jwt.MapClaims{"iss": "https://evil.invalid", "aud": "go-parity-client", "sub": "u1", "iat": now.Unix(), "exp": now.Add(time.Minute).Unix()}),
		"multi_aud":   signID(jwt.MapClaims{"iss": apple.Issuer, "aud": []string{"go-parity-client", "other"}, "sub": "u1", "iat": now.Unix(), "exp": now.Add(time.Minute).Unix()}),
		"missing_exp": signID(jwt.MapClaims{"iss": apple.Issuer, "aud": "go-parity-client", "sub": "u1", "iat": now.Unix()}),
		"missing_iat": signID(jwt.MapClaims{"iss": apple.Issuer, "aud": "go-parity-client", "sub": "u1", "exp": now.Add(time.Minute).Unix()}),
		"expired":     signID(jwt.MapClaims{"iss": apple.Issuer, "aud": "go-parity-client", "sub": "u1", "iat": now.Add(-time.Hour).Unix(), "exp": now.Add(-time.Minute).Unix()}),
		"blank_sub":   signID(jwt.MapClaims{"iss": apple.Issuer, "aud": "go-parity-client", "sub": "   ", "iat": now.Unix(), "exp": now.Add(time.Minute).Unix()}),
	} {
		if _, err := p.VerifyIDToken(t.Context(), badToken); !errors.Is(err, apple.ErrIdentity) {
			t.Fatalf("VerifyIDToken(%s) expected ErrIdentity, got %v", name, err)
		}
	}

	// SigningKeys cache + ResetJWKSCache + enc-only JWKS rejection.
	keys, err := p.SigningKeys(t.Context(), false)
	if err != nil || keys[validJWK.Kid] == nil || jwksFetches.Load() != 1 {
		t.Fatalf("SigningKeys expected cached hit, fetches=%d, err=%v", jwksFetches.Load(), err)
	}
	p.ResetJWKSCache()
	keys, err = p.SigningKeys(t.Context(), false)
	if err != nil || keys[validJWK.Kid] == nil || jwksFetches.Load() != 2 {
		t.Fatalf("SigningKeys after ResetJWKSCache expected refetch, fetches=%d, err=%v", jwksFetches.Load(), err)
	}
	p.ResetJWKSCache()
	serveEncKey.Store(true)
	if _, err := p.VerifyIDToken(t.Context(), validToken); !errors.Is(err, apple.ErrIdentity) {
		t.Fatalf("expected enc-only JWKS to fail verification, got %v", err)
	}
	serveEncKey.Store(false)
	p.ResetJWKSCache()

	// Verify edge cases: omitted email falls back to sub@apple with EmailVerified=false;
	// only 400 invalid_grant maps to oauth.ErrRejected (not 400 invalid_client or 500 invalid_grant).
	noEmailUser, err := p.Verify(t.Context(), oauth.Exchange{Code: "go-no-email"})
	if err != nil || noEmailUser.Email != "" || noEmailUser.EmailVerified || noEmailUser.Username != "001234.apple.user@apple" {
		t.Fatalf("unexpected Verify result without email: %+v, err=%v", noEmailUser, err)
	}
	if _, err := p.Verify(t.Context(), oauth.Exchange{Code: "go-invalid-client"}); err == nil || errors.Is(err, oauth.ErrRejected) {
		t.Fatalf("400 invalid_client must not map to oauth.ErrRejected, got %v", err)
	}
	if _, err := p.Verify(t.Context(), oauth.Exchange{Code: "go-500-invalid-grant"}); err == nil || errors.Is(err, oauth.ErrRejected) {
		t.Fatalf("500 invalid_grant must not map to oauth.ErrRejected, got %v", err)
	}
}
