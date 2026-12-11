//go:build js && wasm

package revenuecat

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule payments-revenuecat") }
