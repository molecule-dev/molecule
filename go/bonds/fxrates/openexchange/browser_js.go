//go:build js && wasm

package openexchange

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule fx-rates-openexchange") }
