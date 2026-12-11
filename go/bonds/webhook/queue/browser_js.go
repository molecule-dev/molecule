//go:build js && wasm

package queue

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule webhook-queue") }
