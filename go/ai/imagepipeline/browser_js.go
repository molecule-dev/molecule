//go:build js && wasm

package imagepipeline

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule ai-image-generation-pipeline") }
