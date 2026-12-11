//go:build js && wasm

package openapi

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule openapi") }
