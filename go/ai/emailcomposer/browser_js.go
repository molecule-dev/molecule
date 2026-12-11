//go:build js && wasm

package emailcomposer

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule ai-email-composer") }
