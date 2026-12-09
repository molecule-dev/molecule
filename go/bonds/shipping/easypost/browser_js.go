//go:build js && wasm

package easypost

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule shipping-easypost") }
