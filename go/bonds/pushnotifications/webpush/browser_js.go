//go:build js && wasm

package webpush

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule push-notifications-web-push") }
