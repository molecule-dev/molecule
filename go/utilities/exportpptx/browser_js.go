//go:build js && wasm

package exportpptx

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule export-pptx") }
