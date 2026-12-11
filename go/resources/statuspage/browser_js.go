//go:build js && wasm

package statuspage

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule status-page") }
