// Package env implements configuration backed by process environment values.
package env

import (
	"os"
	"strings"

	"github.com/molecule-dev/molecule/go/core/config"
)

// Provider reads actual process environment values. For applications needing
// isolated settings, inject a provider backed by application-owned values.
type Provider struct{}

var (
	_ config.Mutable  = Provider{}
	_ config.Snapshot = Provider{}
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
