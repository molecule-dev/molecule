//go:build js && wasm

package imagecompositor

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule image-compositor") }
