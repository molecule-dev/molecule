//go:build js && wasm

package coingecko

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule crypto-prices-coingecko") }
