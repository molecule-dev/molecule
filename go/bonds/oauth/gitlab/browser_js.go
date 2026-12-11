//go:build js && wasm

package gitlab

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule oauth-gitlab") }
