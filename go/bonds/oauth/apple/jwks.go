package apple

import (
	"context"
	"crypto/rsa"
	"crypto/x509"
	"encoding/pem"
	"maps"
	"net/http"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/oauthwire"
)

// JWK represents a single RSA public signing key published by Apple's JWKS endpoint.
type JWK struct {
	Kty string `json:"kty"`
	Kid string `json:"kid"`
	Use string `json:"use,omitempty"`
	Alg string `json:"alg,omitempty"`
	N   string `json:"n"`
	E   string `json:"e"`
}

// PublicKey validates and decodes the JWK as an RSA signing public key.
func (k JWK) PublicKey() (*rsa.PublicKey, error) {
	if k.Kty != "RSA" || (k.Use != "" && k.Use != "sig") || (k.Alg != "" && k.Alg != "RS256") {
		return nil, ErrIdentity
	}
	public, valid := oauthwire.RSAPublicKey(k.N, k.E)
	if !valid {
		return nil, ErrIdentity
	}
	return public, nil
}

// PEM encodes the JWK as a PKIX SPKI PEM public key string.
func (k JWK) PEM() (string, error) {
	public, err := k.PublicKey()
	if err != nil {
		return "", err
	}
	der, err := x509.MarshalPKIXPublicKey(public)
	if err != nil {
		return "", ErrIdentity
	}
	return string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der})), nil
}

// ResetJWKSCache clears the provider's cached Apple signing keys and rotation cooldown.
func (p *Provider) ResetJWKSCache() {
	p.keys.reset()
}

// SigningKeys returns a snapshot of Apple's cached RSA signing keys keyed by kid,
// fetching from the JWKS endpoint when empty, expired, or when refreshOnMiss is
// requested outside the rotation cooldown.
func (p *Provider) SigningKeys(ctx context.Context, refreshOnMiss bool) (map[string]*rsa.PublicKey, error) {
	return p.keys.all(ctx, refreshOnMiss)
}

type keyCache struct {
	endpoint string
	http     httpclient.Client
	clock    func() time.Time

	mu          sync.Mutex
	values      map[string]*rsa.PublicKey
	expires     time.Time
	lastAttempt time.Time
	refreshing  chan struct{}
}

func (c *keyCache) get(ctx context.Context, id string) (*rsa.PublicKey, error) {
	if id == "" || len(id) > 160 {
		return nil, ErrIdentity
	}
	c.mu.Lock()
	now := c.clock()
	if key := c.values[id]; key != nil && now.Before(c.expires) {
		c.mu.Unlock()
		return key, nil
	}
	if pending := c.refreshing; pending != nil {
		c.mu.Unlock()
		select {
		case <-pending:
			return c.cached(id)
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	if !c.lastAttempt.IsZero() && now.Sub(c.lastAttempt) < 10*time.Second {
		c.mu.Unlock()
		return nil, ErrIdentity
	}
	c.lastAttempt = now
	refresh := make(chan struct{})
	c.refreshing = refresh
	c.mu.Unlock()
	keys, err := c.download(ctx)
	c.mu.Lock()
	if err == nil {
		c.values, c.expires = keys, c.clock().Add(JWKSCacheTTL)
	}
	c.refreshing = nil
	close(refresh)
	c.mu.Unlock()
	if err != nil {
		return nil, err
	}
	return c.cached(id)
}

func (c *keyCache) reset() {
	c.mu.Lock()
	c.values = nil
	c.expires = time.Time{}
	c.lastAttempt = time.Time{}
	c.mu.Unlock()
}

func (c *keyCache) all(ctx context.Context, refreshOnMiss bool) (map[string]*rsa.PublicKey, error) {
	c.mu.Lock()
	now := c.clock()
	if len(c.values) > 0 && now.Before(c.expires) &&
		(!refreshOnMiss || (!c.lastAttempt.IsZero() && now.Sub(c.lastAttempt) < 10*time.Second)) {
		out := maps.Clone(c.values)
		c.mu.Unlock()
		return out, nil
	}
	if pending := c.refreshing; pending != nil {
		c.mu.Unlock()
		select {
		case <-pending:
			return c.cachedAll()
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	if !c.lastAttempt.IsZero() && now.Sub(c.lastAttempt) < 10*time.Second {
		if len(c.values) > 0 && now.Before(c.expires) {
			out := maps.Clone(c.values)
			c.mu.Unlock()
			return out, nil
		}
		c.mu.Unlock()
		return nil, ErrIdentity
	}
	c.lastAttempt = now
	refresh := make(chan struct{})
	c.refreshing = refresh
	c.mu.Unlock()
	keys, err := c.download(ctx)
	c.mu.Lock()
	if err == nil {
		c.values, c.expires = keys, c.clock().Add(JWKSCacheTTL)
	}
	c.refreshing = nil
	close(refresh)
	c.mu.Unlock()
	if err != nil {
		return nil, err
	}
	return c.cachedAll()
}

func (c *keyCache) cachedAll() (map[string]*rsa.PublicKey, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.values) > 0 && c.clock().Before(c.expires) {
		return maps.Clone(c.values), nil
	}
	return nil, ErrIdentity
}

func (c *keyCache) cached(id string) (*rsa.PublicKey, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if key := c.values[id]; key != nil && c.clock().Before(c.expires) {
		return key, nil
	}
	return nil, ErrIdentity
}

func (c *keyCache) download(ctx context.Context) (map[string]*rsa.PublicKey, error) {
	keys, response, err := httpclient.JSON[struct{ Keys []JWK }](ctx, c.http, httpclient.Request{
		Method: http.MethodGet, URL: c.endpoint, Header: http.Header{"Accept": {"application/json"}},
	})
	if err != nil || response.Status < 200 || response.Status >= 300 || len(keys.Keys) == 0 || len(keys.Keys) > 64 {
		return nil, ErrIdentity
	}
	result := make(map[string]*rsa.PublicKey, len(keys.Keys))
	for _, key := range keys.Keys {
		if key.Kid == "" || len(key.Kid) > 160 {
			continue
		}
		public, err := key.PublicKey()
		if err != nil {
			continue
		}
		if _, duplicate := result[key.Kid]; duplicate {
			return nil, ErrIdentity
		}
		result[key.Kid] = public
	}
	if len(result) == 0 {
		return nil, ErrIdentity
	}
	return result, nil
}
