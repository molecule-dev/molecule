//go:build js && wasm

package mirror

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule uploads-mirror") }
