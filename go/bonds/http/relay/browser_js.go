//go:build js && wasm

package relay

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule http-relay") }
