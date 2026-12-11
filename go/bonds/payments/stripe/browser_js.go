//go:build js && wasm

package stripe

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule payments-stripe") }
