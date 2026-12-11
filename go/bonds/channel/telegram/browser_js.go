//go:build js

package telegram

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule channel-telegram") }
