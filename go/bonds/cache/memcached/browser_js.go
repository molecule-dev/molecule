//go:build js && wasm

package memcached

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule cache-memcached") }
