//go:build js && wasm

package zoom

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule video-meetings-zoom") }
