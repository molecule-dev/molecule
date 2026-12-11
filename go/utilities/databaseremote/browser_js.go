//go:build js && wasm

package databaseremote

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule database-remote") }
