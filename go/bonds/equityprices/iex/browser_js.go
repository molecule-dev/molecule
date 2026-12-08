//go:build js && wasm

package iex

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule equity-prices-iex") }
