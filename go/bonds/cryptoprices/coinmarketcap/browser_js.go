//go:build js && wasm

package coinmarketcap

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule crypto-prices-coinmarketcap") }
