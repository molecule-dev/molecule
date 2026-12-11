//go:build js && wasm

package hls

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule media-streaming-hls") }
