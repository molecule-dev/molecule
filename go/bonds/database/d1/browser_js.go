//go:build js && wasm

package d1

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule database-d1") }
