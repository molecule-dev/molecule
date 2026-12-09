//go:build js && wasm

package pgvector

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule ai-vector-store-pgvector") }
