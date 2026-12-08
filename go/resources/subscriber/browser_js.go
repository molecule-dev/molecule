//go:build js && wasm

package subscriber

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule resource-subscriber") }
