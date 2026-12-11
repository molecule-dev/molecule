//go:build js && wasm

package claudecode

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule agent-runtime-claude-code") }
