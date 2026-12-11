//go:build js && wasm

package linkpreview

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule link-preview") }
