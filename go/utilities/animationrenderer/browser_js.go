//go:build js && wasm

package animationrenderer

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule animation-renderer") }
