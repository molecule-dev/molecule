//go:build js && wasm

package wikipage

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule resource-wiki-page") }
