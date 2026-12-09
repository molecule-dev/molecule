//go:build js && wasm

package twilio

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule sms-twilio") }
