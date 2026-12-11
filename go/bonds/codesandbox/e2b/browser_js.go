//go:build js && wasm

package e2b

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule code-sandbox-e2b") }
