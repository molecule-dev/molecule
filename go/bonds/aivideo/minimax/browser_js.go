//go:build js && wasm

package minimax

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule ai-video-generation-minimax") }
