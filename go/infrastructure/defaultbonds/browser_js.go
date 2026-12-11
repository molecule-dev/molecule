//go:build js && wasm

package defaultbonds

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule defaultbonds") }
