//go:build js && wasm

package nethttp

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule process-lifecycle-express") }
