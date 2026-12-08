//go:build js && wasm

package s3

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule deploy-target-s3") }
