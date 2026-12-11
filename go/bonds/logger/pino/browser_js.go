//go:build js && wasm

package pino

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule logger-pino") }
