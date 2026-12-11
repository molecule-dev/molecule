//go:build js && wasm

package molecule

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule ai-image-generation-molecule") }
