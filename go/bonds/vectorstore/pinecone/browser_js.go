//go:build js && wasm

package pinecone

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule ai-vector-store-pinecone") }
