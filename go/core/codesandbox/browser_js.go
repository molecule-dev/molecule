//go:build js && wasm

package codesandbox

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule code-sandbox") }
