//go:build js && wasm

package ses

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule emails-inbound-ses") }
