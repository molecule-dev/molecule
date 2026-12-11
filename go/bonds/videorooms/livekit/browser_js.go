//go:build js && wasm

package livekit

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule video-rooms-livekit") }
