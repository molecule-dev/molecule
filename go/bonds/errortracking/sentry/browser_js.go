//go:build js && wasm

package sentry

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule error-tracking-sentry") }
