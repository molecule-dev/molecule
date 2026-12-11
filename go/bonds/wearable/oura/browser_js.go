//go:build js && wasm

package oura

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule wearable-oura") }
