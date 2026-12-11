//go:build js && wasm

package stripeidentity

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule kyc-stripe-identity") }
