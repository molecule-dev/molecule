//go:build js && wasm

package microsoft

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule calendar-microsoft") }
