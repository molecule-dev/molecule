//go:build js && wasm

package openmeteo

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule weather-open-meteo") }
