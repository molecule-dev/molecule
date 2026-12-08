//go:build js && wasm

package polygon

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule equity-prices-polygon") }
