//go:build js && wasm

package shippo

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule shipping-shippo") }
