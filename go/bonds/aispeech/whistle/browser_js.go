//go:build js && wasm

package whistle

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule ai-speech-whistle") }
