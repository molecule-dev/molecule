//go:build js && wasm

package product

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule resource-product") }
