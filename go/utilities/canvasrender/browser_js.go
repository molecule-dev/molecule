//go:build js && wasm

package canvasrender

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule canvas-render") }
