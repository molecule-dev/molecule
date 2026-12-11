//go:build js && wasm

package documentextraction

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule ai-document-extraction") }
