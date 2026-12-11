package microsoft

import (
	"context"
	"crypto"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/oauthwire"
)

var errSigningKeyRequest = errors.New("Microsoft OAuth: could not load the signing keys")

type JWK struct {
	Kty    string `json:"kty"`
	Use    string `json:"use,omitempty"`
	Kid    string `json:"kid"`
	N      string `json:"n"`
	E      string `json:"e"`
	Alg    string `json:"alg,omitempty"`
	Issuer string `json:"issuer,omitempty"`
}

func (key JWK) publicRSA() (*rsa.PublicKey, bool) {
	if key.Kty != "RSA" || key.Use != "" && key.Use != "sig" || key.Alg != "" && key.Alg != "RS256" {
		return nil, false
	}
	return oauthwire.RSAPublicKey(key.N, key.E)
}

func VerifyRS256Signature(jwk JWK, signingInput, signature string) bool {
	key, valid := jwk.publicRSA()
	if !valid || len(signingInput) > 32<<10 || len(signature) > 1400 {
		return false
	}
	raw, err := base64.RawURLEncoding.Strict().DecodeString(signature)
	if err != nil {
		return false
	}
	hash := sha256.Sum256([]byte(signingInput))
	return rsa.VerifyPKCS1v15(key, crypto.SHA256, hash[:], raw) == nil
}

type signingKey struct {
	public *rsa.PublicKey
	jwk    JWK
}

type signingKeys struct {
	endpoint string
	client   httpclient.Client
	clock    func() time.Time

	mu          sync.Mutex
	values      map[string]signingKey
	expires     time.Time
	lastMiss    time.Time
	loadFailure time.Time
	pending     chan struct{}
}

func (cache *signingKeys) get(ctx context.Context, id string) (signingKey, error) {
	if id == "" || len(id) > 160 {
		return signingKey{}, ErrIdentity
	}
	values, err := cache.load(ctx, id, false, true)
	if err != nil {
		return signingKey{}, err
	}
	key, found := values[id]
	if !found {
		return signingKey{}, ErrIdentity
	}
	return key, nil
}

func JWKSURLFor(tenantID string) string {
	if !tenant.MatchString(tenantID) || tenantID == "." || tenantID == ".." {
		return ""
	}
	return "https://login.microsoftonline.com/" + tenantID + "/discovery/v2.0/keys"
}

// SigningKeys returns the cached public discovery keys. Force requests a fresh document.
func (p *Provider) SigningKeys(ctx context.Context, force bool) ([]JWK, error) {
	values, err := p.keys.load(ctx, "", force, false)
	if err != nil {
		return nil, err
	}
	keys := make([]JWK, 0, len(values))
	for _, item := range values {
		keys = append(keys, item.jwk)
	}
	slices.SortFunc(keys, func(a, b JWK) int { return strings.Compare(a.Kid, b.Kid) })
	return keys, nil
}

// ClearSigningKeys discards the provider's cached public keys and rotation cooldown.
func (p *Provider) ClearSigningKeys(ctx context.Context) error {
	for {
		p.keys.mu.Lock()
		pending := p.keys.pending
		if pending == nil {
			p.keys.values = nil
			p.keys.expires, p.keys.lastMiss, p.keys.loadFailure = time.Time{}, time.Time{}, time.Time{}
			p.keys.mu.Unlock()
			return nil
		}
		p.keys.mu.Unlock()
		select {
		case <-pending:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

func (cache *signingKeys) load(ctx context.Context, id string, force, refreshMissing bool) (map[string]signingKey, error) {
	cache.mu.Lock()
	now := cache.clock()
	fresh := now.Before(cache.expires)
	if values := cache.values; fresh && !force && (!refreshMissing || values[id].public != nil) {
		cache.mu.Unlock()
		return values, nil
	}
	if pending := cache.pending; pending != nil {
		cache.mu.Unlock()
		select {
		case <-pending:
			return cache.cached()
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	if !force && !cache.loadFailure.IsZero() && now.Sub(cache.loadFailure) < 30*time.Second {
		cache.mu.Unlock()
		return nil, errSigningKeyRequest
	}
	if fresh && refreshMissing && !force {
		if !cache.lastMiss.IsZero() && now.Sub(cache.lastMiss) < 30*time.Second {
			cache.mu.Unlock()
			return nil, ErrIdentity
		}
		cache.lastMiss = now
	}
	pending := make(chan struct{})
	cache.pending = pending
	cache.mu.Unlock()
	keys, err := cache.fetch(ctx)
	cache.mu.Lock()
	if err == nil {
		cache.values, cache.expires = keys, cache.clock().Add(time.Hour)
		cache.loadFailure = time.Time{}
	} else if ctx.Err() == nil {
		cache.loadFailure = cache.clock()
	}
	cache.pending = nil
	close(pending)
	cache.mu.Unlock()
	if err != nil {
		return nil, err
	}
	return keys, nil
}

func (cache *signingKeys) cached() (map[string]signingKey, error) {
	cache.mu.Lock()
	defer cache.mu.Unlock()
	if cache.clock().Before(cache.expires) {
		return cache.values, nil
	}
	return nil, errSigningKeyRequest
}

func (cache *signingKeys) fetch(ctx context.Context) (map[string]signingKey, error) {
	response, metadata, err := httpclient.JSON[struct{ Keys []JWK }](ctx, cache.client, httpclient.Request{
		Method: http.MethodGet, URL: cache.endpoint, Header: http.Header{"Accept": {"application/json"}},
	})
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if err != nil || metadata.Status != http.StatusOK || len(response.Keys) == 0 || len(response.Keys) > 128 {
		return nil, errSigningKeyRequest
	}
	keys := make(map[string]signingKey, len(response.Keys))
	for _, jwk := range response.Keys {
		if jwk.Kid == "" || len(jwk.Kid) > 160 || len(jwk.Issuer) > 255 {
			continue
		}
		public, valid := jwk.publicRSA()
		if !valid {
			continue
		}
		if _, duplicate := keys[jwk.Kid]; duplicate {
			return nil, errSigningKeyRequest
		}
		keys[jwk.Kid] = signingKey{public: public, jwk: jwk}
	}
	if len(keys) == 0 {
		return nil, errSigningKeyRequest
	}
	return keys, nil
}
