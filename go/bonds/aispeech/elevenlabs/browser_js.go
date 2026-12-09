//go:build js && wasm

package elevenlabs

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule ai-speech-elevenlabs") }
