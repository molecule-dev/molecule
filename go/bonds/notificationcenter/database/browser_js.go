//go:build js && wasm

package database

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule notification-center-database") }
