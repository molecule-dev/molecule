//go:build js && wasm

package agentmail

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule emails-inbound-agentmail") }
