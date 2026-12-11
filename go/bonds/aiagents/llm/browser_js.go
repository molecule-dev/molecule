//go:build js && wasm

package llm

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule ai-agents-llm") }
