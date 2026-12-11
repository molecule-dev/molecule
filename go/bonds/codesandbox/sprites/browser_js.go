//go:build js && wasm

package sprites

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule code-sandbox-flyio-sprites") }
