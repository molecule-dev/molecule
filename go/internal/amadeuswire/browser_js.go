//go:build js && wasm

package amadeuswire

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule amadeus") }
