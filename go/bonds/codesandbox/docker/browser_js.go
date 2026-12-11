//go:build js && wasm

package docker

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule code-sandbox-docker") }
