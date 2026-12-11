//go:build js && wasm

package apple

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule payments-apple") }
