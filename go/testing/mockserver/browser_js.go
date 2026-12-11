//go:build js && wasm

package mockserver

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule mock-server") }
