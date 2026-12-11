//go:build js && wasm

package capture

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule payments-capture") }
