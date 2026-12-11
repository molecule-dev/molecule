//go:build js

package yjs

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule realtime-yjs") }
