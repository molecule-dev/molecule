//go:build js && wasm

package kandinsky

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule ai-video-generation-kandinsky") }
