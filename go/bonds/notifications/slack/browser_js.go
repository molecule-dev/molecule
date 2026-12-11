//go:build js && wasm

package slack

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule notifications-slack") }
