//go:build js && wasm

package generic

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule oauth-client-generic") }
