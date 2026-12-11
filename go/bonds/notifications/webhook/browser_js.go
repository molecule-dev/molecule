//go:build js && wasm

package webhook

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule notifications-webhook") }
