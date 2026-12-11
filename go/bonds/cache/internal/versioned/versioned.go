// Package versioned implements tag invalidation and namespace clearing on
// remote key-value services that support atomic insert-if-absent.
package versioned

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"regexp"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/cache/internal/operations"
	"github.com/molecule-dev/molecule/go/core/cache"
)

// Backend is the native operation subset needed for shared versioned storage.
type Backend interface {
	Read(context.Context, string) ([]byte, bool, error)
	Write(context.Context, string, []byte, time.Duration) error
	Add(context.Context, string, []byte) (bool, error)
	Remove(context.Context, string) (bool, error)
	Ping(context.Context) error
	Close() error
}

type sharedOperations = operations.Operations

// Provider is a remote cache with distributed invalidation through random
// epochs. If a backend evicts an epoch marker, old values remain unreachable.
type Provider struct {
	sharedOperations
	backend   Backend
	namespace string
	ttl       time.Duration
	mu        sync.RWMutex
	closed    bool
	closeErr  error
}

type value struct {
	Data []byte            `json:"data"`
	Tags map[string]string `json:"tags,omitempty"`
}

var validNamespace = regexp.MustCompile(`^[A-Za-z0-9._-]{1,80}$`)
var errClosed = errors.New("cache: provider is closed")

var _ cache.Provider = (*Provider)(nil)

// New constructs an isolated namespace. A bounded default TTL reclaims data
// invalidated by Clear even on backends without namespace enumeration.
func New(backend Backend, namespace string, defaultTTL time.Duration) (*Provider, error) {
	if backend == nil || !validNamespace.MatchString(namespace) || defaultTTL < 0 {
		return nil, errors.New("cache: invalid remote backend, namespace or TTL")
	}
	if defaultTTL == 0 {
		defaultTTL = 24 * time.Hour
	}
	p := &Provider{backend: backend, namespace: namespace + ":", ttl: defaultTTL}
	p.sharedOperations.Store = p
	return p, nil
}

func (p *Provider) epoch(ctx context.Context, key string) (string, error) {
	for range 4 {
		data, found, err := p.backend.Read(ctx, key)
		if err != nil {
			return "", err
		}
		if found && validNamespace.Match(data) {
			return string(data), nil
		}
		if found {
			return "", errors.New("cache: invalid namespace marker")
		}
		next := rand.Text()
		added, err := p.backend.Add(ctx, key, []byte(next))
		if err != nil {
			return "", err
		}
		if added {
			return next, nil
		}
	}
	return "", errors.New("cache: could not initialize namespace marker")
}

func digest(key string) string {
	sum := sha256.Sum256([]byte(key))
	return hex.EncodeToString(sum[:])
}

func (p *Provider) prefix(ctx context.Context) (string, error) {
	epoch, err := p.epoch(ctx, p.namespace+"generation")
	if err != nil {
		return "", err
	}
	return p.namespace + epoch + ":", nil
}

// Get resolves the current namespace and ignores values from invalidated tags.
func (p *Provider) Get(ctx context.Context, key string) ([]byte, bool, error) {
	release, err := p.begin()
	if err != nil {
		return nil, false, err
	}
	defer release()
	prefix, err := p.prefix(ctx)
	if err != nil {
		return nil, false, err
	}
	return p.read(ctx, prefix, key)
}

func (p *Provider) read(ctx context.Context, prefix, key string) ([]byte, bool, error) {
	raw, found, err := p.backend.Read(ctx, prefix+"value:"+digest(key))
	if err != nil || !found {
		return nil, false, err
	}
	var entry value
	if err := json.Unmarshal(raw, &entry); err != nil {
		return nil, false, errors.New("cache: invalid stored entry")
	}
	for tag, generation := range entry.Tags {
		current, found, err := p.backend.Read(ctx, p.namespace+"tag:"+tag)
		if err != nil {
			return nil, false, err
		}
		if !found || string(current) != generation {
			return nil, false, nil
		}
	}
	return entry.Data, true, nil
}

// Set stores a value and captures its tags' current invalidation epochs.
func (p *Provider) Set(ctx context.Context, key string, data []byte, options cache.Options) error {
	if key == "" || options.TTL < 0 || len(options.Tags) > 64 {
		return errors.New("cache: invalid key, TTL or tag count")
	}
	if options.NoExpiration {
		return errors.New("cache: entries in a versioned namespace require an expiration")
	}
	release, err := p.begin()
	if err != nil {
		return err
	}
	defer release()
	prefix, err := p.prefix(ctx)
	if err != nil {
		return err
	}
	entry := value{Data: data, Tags: make(map[string]string, len(options.Tags))}
	for _, tag := range options.Tags {
		id := digest(tag)
		generation, err := p.epoch(ctx, p.namespace+"tag:"+id)
		if err != nil {
			return err
		}
		entry.Tags[id] = generation
	}
	ttl := options.TTL
	if ttl == 0 {
		ttl = p.ttl
	}
	encoded, err := json.Marshal(entry)
	if err != nil {
		return err
	}
	return p.backend.Write(ctx, prefix+"value:"+digest(key), encoded, ttl)
}

// Delete removes a key from the current namespace.
func (p *Provider) Delete(ctx context.Context, key string) (bool, error) {
	release, err := p.begin()
	if err != nil {
		return false, err
	}
	defer release()
	prefix, err := p.prefix(ctx)
	if err != nil {
		return false, err
	}
	return p.backend.Remove(ctx, prefix+"value:"+digest(key))
}

// InvalidateTag publishes a new generation for a tag.
func (p *Provider) InvalidateTag(ctx context.Context, tag string) error {
	return p.replaceEpoch(ctx, p.namespace+"tag:"+digest(tag))
}

// Clear invalidates this provider namespace without affecting other projects.
func (p *Provider) Clear(ctx context.Context) error {
	return p.replaceEpoch(ctx, p.namespace+"generation")
}

func (p *Provider) replaceEpoch(ctx context.Context, key string) error {
	release, err := p.begin()
	if err != nil {
		return err
	}
	defer release()
	return p.backend.Write(ctx, key, []byte(rand.Text()), 0)
}

// Ping checks remote reachability.
func (p *Provider) Ping(ctx context.Context) error {
	release, err := p.begin()
	if err != nil {
		return err
	}
	defer release()
	return p.backend.Ping(ctx)
}

func (p *Provider) begin() (func(), error) {
	p.mu.RLock()
	if p.closed {
		p.mu.RUnlock()
		return nil, errClosed
	}
	return p.mu.RUnlock, nil
}

// Close releases native connections owned by this provider.
func (p *Provider) Close() error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.closed {
		p.closed = true
		p.closeErr = p.backend.Close()
	}
	return p.closeErr
}
