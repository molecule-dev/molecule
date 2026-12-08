//go:build js && wasm

package testkit

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule testing") }
