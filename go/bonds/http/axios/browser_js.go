//go:build js && wasm

package axios

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule http-axios") }
