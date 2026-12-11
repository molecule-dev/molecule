//go:build js && wasm

package notificationpreferences

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule notifications-preferences") }
