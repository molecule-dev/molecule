package apple

import (
	"context"
	"crypto/rsa"
	"encoding/base64"
	"math/big"
	"net/http"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/core/httpclient"
)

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
		c.values, c.expires = keys, c.clock().Add(time.Hour)
	}
	c.refreshing = nil
	close(refresh)
	c.mu.Unlock()
	if err != nil {
		return nil, err
	}
	return c.cached(id)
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
	type jwk struct{ Kty, Kid, Use, Alg, N, E string }
	keys, response, err := httpclient.JSON[struct{ Keys []jwk }](ctx, c.http, httpclient.Request{
		Method: http.MethodGet, URL: c.endpoint, Header: http.Header{"Accept": {"application/json"}},
	})
	if err != nil || response.Status < 200 || response.Status >= 300 || len(keys.Keys) == 0 || len(keys.Keys) > 64 {
		return nil, ErrIdentity
	}
	result := make(map[string]*rsa.PublicKey, len(keys.Keys))
	for _, key := range keys.Keys {
		if key.Kty != "RSA" || key.Use != "sig" || key.Alg != "RS256" || key.Kid == "" || len(key.Kid) > 160 || len(key.N) > 1400 || len(key.E) > 8 {
			continue
		}
		n, nErr := base64.RawURLEncoding.DecodeString(key.N)
		e, eErr := base64.RawURLEncoding.DecodeString(key.E)
		if nErr != nil || eErr != nil || len(e) == 0 || len(e) > 4 {
			continue
		}
		modulus := new(big.Int).SetBytes(n)
		exponent := new(big.Int).SetBytes(e).Int64()
		if modulus.BitLen() < 2048 || modulus.BitLen() > 8192 || modulus.Bit(0) == 0 || exponent <= 1 || exponent%2 == 0 || exponent > 2147483647 {
			continue
		}
		if _, duplicate := result[key.Kid]; duplicate {
			return nil, ErrIdentity
		}
		result[key.Kid] = &rsa.PublicKey{N: modulus, E: int(exponent)}
	}
	if len(result) == 0 {
		return nil, ErrIdentity
	}
	return result, nil
}
