//go:build js && wasm

package mjml

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule templating-mjml") }
