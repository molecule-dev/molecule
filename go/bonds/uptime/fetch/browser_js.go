//go:build js && wasm

package fetch

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule uptime-fetch") }
