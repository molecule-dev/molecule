//go:build js && wasm

package daily

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule video-rooms-daily-co") }
