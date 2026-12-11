//go:build js && wasm

package roomtype

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule room-type") }
