// Package env implements configuration backed by process environment values.
package env

import (
	"maps"
	"os"
	"strings"
	"sync"

	"github.com/molecule-dev/molecule/go/core/config"
)

// Scoped stores application settings independently of the process environment.
type Scoped struct {
	mu     sync.RWMutex
	values map[string]string
}

func NewScoped(values map[string]string) *Scoped {
	return &Scoped{values: maps.Clone(values)}
}

func (p *Scoped) Lookup(key string) (string, bool) {
	p.mu.RLock()
	defer p.mu.RUnlock()
	value, exists := p.values[key]
	return value, exists
}

func (p *Scoped) Set(key, value string) error {
	if key == "" || strings.ContainsAny(key, "=\x00") || strings.ContainsRune(value, 0) {
		return config.ErrInvalidKey
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.values == nil {
		p.values = make(map[string]string)
	}
	p.values[key] = value
	return nil
}

func (p *Scoped) All() map[string]string {
	p.mu.RLock()
	defer p.mu.RUnlock()
	return maps.Clone(p.values)
}

// Validate checks the schema against a stable copy of the scoped bindings.
func (p *Scoped) Validate(rules []config.Rule) config.Validation {
	return config.Validate(&Scoped{values: p.All()}, rules)
}

// Provider reads actual process environment values. For applications needing
// isolated settings, inject a provider backed by application-owned values.
type Provider struct{}

var (
	_ config.Mutable   = Provider{}
	_ config.Snapshot  = Provider{}
	_ config.Validator = Provider{}
	_ config.Validator = (*Scoped)(nil)
)

// Lookup reads a binding directly from the process environment.
func (Provider) Lookup(key string) (string, bool) { return os.LookupEnv(key) }

// Set overrides an environment variable intentionally for the whole process.
func (Provider) Set(key, value string) error {
	if key == "" || strings.ContainsAny(key, "=\x00") || strings.ContainsRune(value, 0) {
		return config.ErrInvalidKey
	}
	return os.Setenv(key, value)
}

// All returns a snapshot, including sensitive values. Handle it as credentials.
func (Provider) All() map[string]string {
	items := os.Environ()
	snapshot := make(map[string]string, len(items))
	for _, item := range items {
		key, value, _ := strings.Cut(item, "=")
		snapshot[key] = value
	}
	return snapshot
}

// Validate checks the schema against a single environment snapshot.
func (p Provider) Validate(rules []config.Rule) config.Validation {
	return config.Validate(&Scoped{values: p.All()}, rules)
}
