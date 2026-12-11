//go:build js && wasm

package sharp

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule image-sharp") }
