//go:build js && wasm

package sendmail

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule emails-sendmail") }
