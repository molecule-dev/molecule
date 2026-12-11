//go:build js && wasm

package posthog

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule analytics-posthog") }
