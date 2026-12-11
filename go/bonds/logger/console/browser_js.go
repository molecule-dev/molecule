//go:build js && wasm

package console

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule logger-console") }
