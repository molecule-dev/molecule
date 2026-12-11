//go:build js && wasm

package linkedin

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule oauth-linkedin") }
