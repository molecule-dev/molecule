//go:build js && wasm

package sqs

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule queue-sqs") }
