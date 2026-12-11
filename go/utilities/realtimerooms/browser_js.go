//go:build js && wasm

package realtimerooms

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule realtime-rooms") }
