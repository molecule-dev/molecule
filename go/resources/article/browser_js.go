//go:build js && wasm

package article

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule resource-article") }
