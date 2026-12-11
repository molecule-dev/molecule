//go:build js && wasm

package formulaengine

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule formula-engine") }
