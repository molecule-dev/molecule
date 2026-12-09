//go:build js && wasm

package reportdb

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule reporting-database") }
