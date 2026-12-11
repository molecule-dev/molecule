//go:build js && wasm

package casbin

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule permissions-casbin") }
