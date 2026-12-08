//go:build js && wasm

package axiom

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule logger-axiom") }
