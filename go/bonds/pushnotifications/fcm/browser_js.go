//go:build js && wasm

package fcm

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule push-notifications-fcm") }
