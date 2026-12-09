//go:build js && wasm

package openai

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule content-moderation-openai") }
