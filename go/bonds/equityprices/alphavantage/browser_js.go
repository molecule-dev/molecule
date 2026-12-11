//go:build js && wasm

package alphavantage

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule equity-prices-alpha-vantage") }
