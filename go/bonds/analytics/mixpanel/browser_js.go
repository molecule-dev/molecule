//go:build js && wasm

package mixpanel

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule analytics-mixpanel") }
