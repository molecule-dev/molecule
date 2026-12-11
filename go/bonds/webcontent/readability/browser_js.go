//go:build js && wasm

package readability

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule web-content-readability") }
