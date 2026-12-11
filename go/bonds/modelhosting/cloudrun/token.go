package cloudrun

import (
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/modelhosting"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

const cloudPlatformScope = "https://www.googleapis.com/auth/cloud-platform"

type accountKey struct {
	Email string `json:"client_email"`
	KeyID string `json:"private_key_id"`
	PEM   string `json:"private_key"`
}

type cachedToken struct {
	value string
	until time.Time
}

type tokenSource struct {
	private  *rsa.PrivateKey
	email    string
	keyID    string
	audience string
	wire     vendorwire.Transport
	mutex    sync.Mutex
	cache    map[string]cachedToken
}

func newTokens(raw, endpoint string, client httpclient.Client) (*tokenSource, error) {
	var key accountKey
	if len(raw) > 112<<10 || json.Unmarshal([]byte(raw), &key) != nil || !strings.Contains(key.Email, "@") || strings.ContainsAny(key.Email, "\r\n\x00") {
		return nil, modelhosting.ErrNoProvider
	}
	block, _ := pem.Decode([]byte(key.PEM))
	if block == nil {
		return nil, modelhosting.ErrNoProvider
	}
	var private *rsa.PrivateKey
	switch block.Type {
	case "PRIVATE KEY":
		algorithm, err := x509.ParsePKCS8PrivateKey(block.Bytes)
		if err == nil {
			private, _ = algorithm.(*rsa.PrivateKey)
		}
	case "RSA PRIVATE KEY":
		private, _ = x509.ParsePKCS1PrivateKey(block.Bytes)
	}
	if private == nil || private.N.BitLen() < 2048 || private.N.BitLen() > 8192 {
		return nil, modelhosting.ErrNoProvider
	}
	wire, err := vendorwire.New(endpoint, 10*time.Second, client)
	if err != nil {
		return nil, modelhosting.ErrSpec
	}
	return &tokenSource{private: private, email: key.Email, keyID: key.KeyID, audience: endpoint, wire: wire, cache: make(map[string]cachedToken)}, nil
}

func (source *tokenSource) assertion(at time.Time, audience string) (string, error) {
	metadata := map[string]string{"alg": "RS256", "typ": "JWT"}
	if source.keyID != "" {
		metadata["kid"] = source.keyID
	}
	claims := map[string]any{"iss": source.email, "aud": source.audience, "iat": at.Unix(), "exp": at.Add(time.Hour).Unix()}
	if audience == "" {
		claims["scope"] = cloudPlatformScope
	} else {
		claims["target_audience"] = audience
	}
	header, _ := json.Marshal(metadata)
	payload, _ := json.Marshal(claims)
	encode := base64.RawURLEncoding.EncodeToString
	unsigned := encode(header) + "." + encode(payload)
	digest := sha256.Sum256([]byte(unsigned))
	signature, err := rsa.SignPKCS1v15(rand.Reader, source.private, crypto.SHA256, digest[:])
	if err != nil {
		return "", modelhosting.ErrNoProvider
	}
	return unsigned + "." + encode(signature), nil
}

func (source *tokenSource) get(ctx context.Context, audience string) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	now := time.Now()
	source.mutex.Lock()
	hit := source.cache[audience]
	source.mutex.Unlock()
	if hit.until.After(now.Add(time.Minute)) {
		return hit.value, nil
	}
	assertion, err := source.assertion(now, audience)
	if err != nil {
		return "", err
	}
	form := url.Values{"grant_type": {"urn:ietf:params:oauth:grant-type:jwt-bearer"}, "assertion": {assertion}}
	response, err := source.wire.Do(ctx, httpclient.Request{Method: http.MethodPost, Header: http.Header{"Content-Type": {"application/x-www-form-urlencoded"}}, Body: []byte(form.Encode())})
	if err != nil {
		return "", err
	}
	var result struct {
		AccessToken string `json:"access_token"`
		IDToken     string `json:"id_token"`
		Expires     int    `json:"expires_in"`
	}
	if json.Unmarshal(response.Body, &result) != nil {
		return "", modelhosting.ErrRemote
	}
	token := result.AccessToken
	if audience != "" {
		token = result.IDToken
	}
	if token == "" || len(token) > 24<<10 || strings.ContainsAny(token, " \t\r\n\x00") {
		return "", modelhosting.ErrRemote
	}
	ttl := time.Duration(min(result.Expires, 3600)) * time.Second
	if result.Expires <= 0 {
		ttl = 55 * time.Minute
	}
	source.mutex.Lock()
	if len(source.cache) >= 128 {
		clear(source.cache)
	}
	source.cache[audience] = cachedToken{value: token, until: now.Add(ttl)}
	source.mutex.Unlock()
	return token, nil
}
