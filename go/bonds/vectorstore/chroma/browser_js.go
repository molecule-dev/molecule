//go:build js && wasm

package chroma

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule ai-vector-store-chroma") }
