//go:build js && wasm

package audiorender

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule audio-render") }
