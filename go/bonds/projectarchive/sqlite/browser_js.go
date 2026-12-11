//go:build js && wasm

package sqlite

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule project-archive-external-state-sqlite") }
