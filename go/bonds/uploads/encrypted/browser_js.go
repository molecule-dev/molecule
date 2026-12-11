//go:build js && wasm

package encrypted

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule uploads-encrypted") }
