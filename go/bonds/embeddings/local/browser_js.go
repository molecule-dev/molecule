//go:build js && wasm

package local

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule ai-embeddings-local") }
