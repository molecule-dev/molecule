//go:build js && wasm

package google

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule geolocation-google") }
