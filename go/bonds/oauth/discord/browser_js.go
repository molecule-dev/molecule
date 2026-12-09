//go:build js && wasm

package discord

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule oauth-discord") }
