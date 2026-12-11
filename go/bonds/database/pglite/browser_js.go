//go:build js && wasm

package pglite

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule database-pglite") }
