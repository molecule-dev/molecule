//go:build js && wasm

package vonage

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule sms-vonage") }
