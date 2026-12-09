//go:build js && wasm

package postgresql

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule instance-leadership-postgresql") }
