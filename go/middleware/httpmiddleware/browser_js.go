//go:build js && wasm

package httpmiddleware

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule http-middleware") }
