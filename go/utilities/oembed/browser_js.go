//go:build js && wasm

package oembed

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule oembed") }
