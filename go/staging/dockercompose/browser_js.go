//go:build js && wasm

package dockercompose

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule staging-docker-compose") }
