//go:build js && wasm

package mailgun

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule emails-inbound-mailgun") }
