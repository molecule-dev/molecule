//go:build js && wasm

package handlebars

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule templating-handlebars") }
