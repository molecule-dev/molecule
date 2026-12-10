//go:build js && wasm

package twitter

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule oauth-twitter") }
