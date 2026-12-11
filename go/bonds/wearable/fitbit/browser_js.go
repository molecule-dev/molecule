//go:build js && wasm

package fitbit

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule wearable-fitbit") }
