//go:build js && wasm

package tesseract

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule ocr-tesseract") }
