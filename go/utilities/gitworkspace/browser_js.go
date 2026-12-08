//go:build js && wasm

package gitworkspace

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule git-workspace") }
