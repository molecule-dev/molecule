//go:build js && wasm

package brave

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule web-search-brave") }
