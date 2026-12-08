//go:build js && wasm

package typesense

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule search-typesense") }
