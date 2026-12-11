//go:build js && wasm

package webhookhttp

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule webhook-http") }
