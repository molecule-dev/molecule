//go:build js && wasm

package walletpass

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule wallet-pass") }
