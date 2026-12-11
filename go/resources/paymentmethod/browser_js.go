//go:build js && wasm

package paymentmethod

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule resource-payment-method") }
