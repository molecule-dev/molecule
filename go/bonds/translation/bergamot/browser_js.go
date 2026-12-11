//go:build js && wasm

package bergamot

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule ai-translation-bergamot") }
