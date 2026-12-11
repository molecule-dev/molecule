//go:build js && wasm

package inventory

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule resource-inventory") }
