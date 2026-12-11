//go:build js && wasm

package whatsapp

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule channel-whatsapp") }
