//go:build js && wasm

package pi

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule agent-runtime-pi") }
