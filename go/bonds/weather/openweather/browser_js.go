//go:build js && wasm

package openweather

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule weather-openweather") }
