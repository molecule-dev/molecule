//go:build js && wasm

package videorender

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule video-render") }
