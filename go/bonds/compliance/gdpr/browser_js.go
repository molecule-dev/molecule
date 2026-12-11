//go:build js && wasm

package gdpr

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule compliance-gdpr") }
