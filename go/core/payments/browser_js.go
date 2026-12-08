//go:build js && wasm

package payments

import "syscall/js"

func init() {
	global := js.Global()
	if global.Get("window").IsUndefined() || global.Get("document").IsUndefined() {
		return
	}
	if process := global.Get("process"); process.Type() == js.TypeObject {
		if versions := process.Get("versions"); versions.Type() == js.TypeObject && versions.Get("node").Type() == js.TypeString {
			return
		}
	}
	panic("molecule payments is server-only. Use the API from browser code.")
}
