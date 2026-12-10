package microsoft

import (
	"crypto/rand"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	jwt "github.com/golang-jwt/jwt/v5"

	"github.com/molecule-dev/molecule/go/core/oauth"
)

func TestMicrosoftTokenLifecycle(t *testing.T) {
	const id, secret = "go-client-id", "go-client-fixture-credential"
	const origin = "https://go.example.test/go-microsoft"
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
		requests.Add(1)
		w.Header().Set("Content-Type", "application/json")
		switch request.Method + " " + request.URL.Path {
		case "POST /go-token":
			if request.ParseForm() != nil || request.Form.Get("client_id") != id || request.Form.Get("client_secret") != secret {
				t.Error("token exchange omitted its confidential application credentials")
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			switch request.Form.Get("grant_type") {
			case "authorization_code":
				if request.Form.Get("redirect_uri") != origin || request.Form.Get("code_verifier") != "go-pkce-verifier" {
					t.Error("the Microsoft request lost PKCE or redirect binding")
				}
				if request.Form.Get("code") == "go-bad-grant" {
					w.WriteHeader(http.StatusBadRequest)
					_, _ = io.WriteString(w, `{"error":"invalid_grant","error_description":"go-private-detail"}`)
					return
				}
				_, _ = io.WriteString(w, `{"access_token":"go-access","id_token":"go-oidc","refresh_token":"go-initial-refresh","expires_in":300,"scope":"openid profile"}`)
			case "refresh_token":
				if request.Form.Get("refresh_token") != "go-initial-refresh" || request.Form.Has("code") || request.Form.Has("redirect_uri") || request.Form.Has("code_verifier") {
					t.Error("Microsoft refresh included authorization-code fields or the wrong credential")
				}
				_, _ = io.WriteString(w, `{"access_token":"go-new-access","refresh_token":"go-new-refresh","token_type":"Bearer"}`)
			default:
				t.Error("unexpected grant type")
				w.WriteHeader(http.StatusBadRequest)
			}
		case "GET /go-profile":
			if request.Header.Get("Authorization") != "Bearer go-access" {
				t.Error("Graph did not receive the issued bearer token")
			}
			_, _ = io.WriteString(w, `{"id":"go-graph-id","displayName":null,"mail":null,"userPrincipalName":"go-graph@example.test","givenName":"Go","surname":"Graph","email_verified":true}`)
		default:
			t.Error("the lifecycle reached an unexpected endpoint")
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	config := Config{ClientID: id, ClientSecret: secret, TenantID: "common", DefaultScope: "openid profile",
		AuthorizeURL: server.URL + "/go-authorize", TokenURL: server.URL + "/go-token", ProfileURL: server.URL + "/go-profile", RedirectURI: origin}
	provider, err := New(config)
	if err != nil {
		t.Fatal(err)
	}
	authorize, err := provider.AuthorizationURL(oauth.Authorization{State: "go-state", Challenge: "go-challenge", RedirectURI: origin}, "profile offline_access")
	if err != nil || authorize.Query().Get("scope") != "profile offline_access" || authorize.Query().Get("response_mode") != "query" ||
		authorize.Query().Get("code_challenge_method") != "S256" || authorize.Query().Has("client_secret") {
		t.Fatal("authorization changed state, scope, PKCE or the credential boundary")
	}
	exchange := oauth.Exchange{Code: "go-code", Verifier: "go-pkce-verifier"}
	tokens, err := provider.ExchangeCodeForTokens(t.Context(), exchange)
	if err != nil || tokens.AccessToken != "go-access" || tokens.IDToken != "go-oidc" || tokens.RefreshToken != "go-initial-refresh" ||
		tokens.TokenType != "Bearer" || tokens.ExpiresIn == nil || *tokens.ExpiresIn != 300 || tokens.Scope != "openid profile" {
		t.Fatal("Microsoft did not preserve the complete token set")
	}
	encoded, err := json.Marshal(tokens)
	if err != nil || strings.Contains(string(encoded)+fmt.Sprintf("%#v", tokens), "go-initial-refresh") {
		t.Fatal("the token set leaked credentials during formatting")
	}
	updated, err := provider.RefreshAccessToken(t.Context(), tokens.RefreshToken)
	if err != nil || updated.AccessToken != "go-new-access" || updated.RefreshToken != "go-new-refresh" || updated.ExpiresIn != nil {
		t.Fatal("Microsoft dropped or reused a rotated refresh token")
	}
	user, err := provider.Verify(t.Context(), exchange)
	if err != nil || user.Subject != "go-graph-id" || user.Name != "Go Graph" || user.Email != "go-graph@example.test" || user.EmailVerified ||
		user.ProfileData.JSON() != `{"email":"go-graph@example.test","id":"go-graph-id","name":"Go Graph"}` {
		t.Fatal("Microsoft lost its normalized private profile or treated the mailbox as provider-verified")
	}
	exchange.Code = "go-bad-grant"
	if _, err := provider.ExchangeCodeForTokens(t.Context(), exchange); !errors.Is(err, oauth.ErrRejected) || strings.Contains(err.Error(), "go-private-detail") {
		t.Fatal("Microsoft misclassified the rejected grant or leaked private details")
	}
	prior := requests.Load()
	if _, err := provider.GetUserInfo(t.Context(), "go-bearer\r\n"); err == nil || requests.Load() != prior {
		t.Fatal("an invalid bearer credential reached Graph")
	}
	t.Run("published_provider", func(t *testing.T) {
		checkPublishedMicrosoft(t, server.URL, publishedTokenLifecycle, "OAUTH_MICROSOFT_CLIENT_ID="+id, "OAUTH_MICROSOFT_CLIENT_SECRET="+secret, "APP_ORIGIN="+origin)
	})
}

func TestMicrosoftTenantPinAndSigningKeyRotation(t *testing.T) {
	const directory = "4ee8d89a-4b3a-4d2d-a8c9-00dde7b01001"
	const wrongDirectory = "71b86a5c-0f80-4ecc-9d7b-00dde7b01002"
	const audience = "go-microsoft-id"
	clock := time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC)
	private, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	keys := JWK{Kty: "RSA", Use: "sig", Alg: "RS256", Issuer: "https://login.microsoftonline.com/{tenantid}/v2.0",
		N: base64.RawURLEncoding.EncodeToString(private.N.Bytes()), E: base64.RawURLEncoding.EncodeToString(big.NewInt(int64(private.E)).Bytes())}
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
		if request.URL.Path != "/go-keys" || request.Method != http.MethodGet || request.Header.Get("Authorization") != "" {
			t.Error("the signing keys request included credentials or changed its path")
		}
		current := keys
		current.Kid = "go-original"
		if requests.Add(1) >= 2 {
			current.Kid = "go-rotated"
		}
		_ = json.NewEncoder(w).Encode(map[string][]JWK{"keys": {current}})
	}))
	defer server.Close()
	config := Config{ClientID: audience, ClientSecret: "go-secret-fixture", TenantID: directory, JWKSURL: server.URL + "/go-keys", Clock: func() time.Time { return clock }}
	provider, err := New(config)
	if err != nil {
		t.Fatal(err)
	}
	signed := func(kid, tid, target string, expiration int64) string {
		t.Helper()
		claims := jwt.MapClaims{"sub": "go-identity", "iss": AllowedIssuers(tid, "")[0], "tid": tid,
			"aud": target, "exp": expiration, "iat": clock.Unix(), "email": "go-identity@example.test"}
		token := jwt.NewWithClaims(jwt.SigningMethodRS256, claims)
		token.Header["kid"] = kid
		encoded, err := token.SignedString(private)
		if err != nil {
			t.Fatal(err)
		}
		return encoded
	}
	validUntil := clock.Add(time.Minute).Unix()
	original := signed("go-original", directory, audience, validUntil)
	verified, err := provider.VerifyIDToken(t.Context(), original)
	if err != nil || verified.Subject != "go-identity" || verified.TenantID != directory || verified.ExpiresAt != validUntil || len(verified.Claims) == 0 || requests.Load() != 1 {
		t.Fatal("a valid tenant-pinned token did not yield signed claims")
	}
	parts := strings.Split(original, ".")
	if !VerifyRS256Signature(keys, parts[0]+"."+parts[1], parts[2]) {
		t.Fatal("the standalone RS256 verifier rejected the signed token")
	}
	for _, token := range []string{signed("go-original", wrongDirectory, audience, validUntil), signed("go-original", directory, "go-wrong-audience", validUntil), signed("go-original", directory, audience, clock.Unix())} {
		if _, err := provider.VerifyIDToken(t.Context(), token); !errors.Is(err, ErrIdentity) {
			t.Fatal("a correctly signed token bypassed tenant, audience or expiry checks")
		}
	}
	rotated := signed("go-rotated", directory, audience, validUntil)
	if _, err := provider.VerifyIDToken(t.Context(), rotated); err != nil || requests.Load() != 2 {
		t.Fatal("the first cache miss did not refresh the Microsoft signing keys")
	}
	if _, err := provider.VerifyIDToken(t.Context(), signed("go-unknown", directory, audience, validUntil)); !errors.Is(err, ErrIdentity) || requests.Load() != 2 {
		t.Fatal("an unknown key ID bypassed the refresh rate limit")
	}
	publicKeys, err := provider.SigningKeys(t.Context(), false)
	if err != nil || len(publicKeys) != 1 || publicKeys[0].Kid != "go-rotated" || requests.Load() != 2 ||
		JWKSURLFor(directory) != "https://login.microsoftonline.com/"+directory+"/discovery/v2.0/keys" || JWKSURLFor("../go-other") != "" {
		t.Fatal("Microsoft lost its cached key or allowed a malformed JWKS authority")
	}
	if err := provider.ClearSigningKeys(t.Context()); err != nil {
		t.Fatal(err)
	}
	if _, err := provider.SigningKeys(t.Context(), false); err != nil || requests.Load() != 3 {
		t.Fatal("clearing the provider cache did not force a fresh discovery document")
	}
	config.TenantID = "organizations"
	multi, err := New(config)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := multi.VerifyIDToken(t.Context(), rotated); err != nil {
		t.Fatal("the organizational multi-tenant authority rejected a matching issuer template")
	}
	if _, err := multi.VerifyIDToken(t.Context(), signed("go-rotated", personalTenant, audience, validUntil)); !errors.Is(err, ErrIdentity) {
		t.Fatal("the organizational authority accepted a personal account token")
	}
	t.Run("published_provider", func(t *testing.T) {
		checkPublishedMicrosoft(t, server.URL, publishedIdentity, "GO_FIXTURE_TENANT="+directory, "GO_FIXTURE_AUDIENCE="+audience,
			"GO_FIXTURE_EPOCH="+strconv.FormatInt(clock.Unix(), 10), "GO_FIXTURE_ID_TOKEN="+rotated,
			"GO_FIXTURE_WRONG_TENANT="+signed("go-rotated", wrongDirectory, audience, validUntil))
	})
}

func checkPublishedMicrosoft(t *testing.T, server, script string, env ...string) {
	t.Helper()
	fixture := os.Getenv("MOLECULE_TEST_MICROSOFT_OAUTH_NODE_DIR")
	if fixture == "" {
		t.Skip("requires the published TypeScript Microsoft OAuth package")
	}
	if !filepath.IsAbs(fixture) {
		t.Fatal("configure an absolute path for the Microsoft OAuth reference")
	}
	command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", publishedTransport+script)
	command.Dir = fixture
	command.Env = append([]string{"PATH=" + os.Getenv("PATH"), "GO_FIXTURE_SERVER=" + server}, env...)
	if err := command.Run(); err != nil {
		t.Fatal("the published Microsoft provider did not match the native contract")
	}
}

const publishedTransport = `
import assert from 'node:assert/strict';
import {setClient} from '@molecule/api-http';
import {provider as http} from '@molecule/api-http-fetch';
import {createMicrosoftProvider, getAuthorizeUrl, verify, verifyMicrosoftIdToken, MicrosoftOAuthCodeRejectedError} from '@molecule/api-oauth-microsoft';
const route = (url) => {
  const source = new URL(url);
  const endpoint = source.host === 'graph.microsoft.com' && source.pathname === '/v1.0/me' ? '/go-profile'
    : source.host === 'login.microsoftonline.com' && source.pathname.endsWith('/token') ? '/go-token'
    : source.host === 'login.microsoftonline.com' && source.pathname.endsWith('/keys') ? '/go-keys' : undefined;
  assert.ok(endpoint,'The reference transport only reaches known loopback endpoints');
  return process.env.GO_FIXTURE_SERVER + endpoint;
};
setClient({...http, get:(url,...args)=>http.get(route(url),...args), post:(url,...args)=>http.post(route(url),...args)});
`

const publishedTokenLifecycle = `
const provider=createMicrosoftProvider({defaultScope:'openid profile'});
const auth=new URL(getAuthorizeUrl({state:'go-state',codeChallenge:'go-challenge',redirectUri:process.env.APP_ORIGIN}));
assert.equal(auth.searchParams.get('response_mode'),'query');
assert.equal(auth.searchParams.get('code_challenge_method'),'S256');
assert.equal(auth.searchParams.has('client_secret'),false);
const tokens=await provider.exchangeCodeForTokens('go-code',process.env.APP_ORIGIN,'go-pkce-verifier');
assert.deepEqual(tokens,{accessToken:'go-access',idToken:'go-oidc',refreshToken:'go-initial-refresh',tokenType:'Bearer',expiresIn:300,scope:'openid profile'});
const updated=await provider.refreshAccessToken(tokens.refreshToken);
assert.equal(updated.accessToken,'go-new-access');
assert.equal(updated.refreshToken,'go-new-refresh');
const user=await verify('go-code','go-pkce-verifier',process.env.APP_ORIGIN);
assert.deepEqual([user.oauthId,user.name,user.email,user.emailVerified],['go-graph-id','Go Graph','go-graph@example.test',false]);
assert.deepEqual(user.oauthData,{id:'go-graph-id',email:'go-graph@example.test',name:'Go Graph',picture:undefined});
await assert.rejects(provider.exchangeCodeForTokens('go-bad-grant',process.env.APP_ORIGIN,'go-pkce-verifier'),MicrosoftOAuthCodeRejectedError);
`

const publishedIdentity = `
const config={tenantId:process.env.GO_FIXTURE_TENANT,audience:process.env.GO_FIXTURE_AUDIENCE};
const options={now:()=>Number(process.env.GO_FIXTURE_EPOCH)};
const claims=await verifyMicrosoftIdToken(process.env.GO_FIXTURE_ID_TOKEN,config,options);
assert.deepEqual([claims.sub,claims.tid,claims.email],['go-identity',config.tenantId,'go-identity@example.test']);
await assert.rejects(verifyMicrosoftIdToken(process.env.GO_FIXTURE_WRONG_TENANT,config,options));
`
