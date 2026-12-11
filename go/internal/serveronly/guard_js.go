//go:build js && wasm

// Package serveronly guards server modules when Go runs under JavaScript.
package serveronly

import "syscall/js"

// Guard rejects browser execution while allowing a Node-hosted Go process.
func Guard(module string) {
	global := js.Global()
	if global.Get("window").IsUndefined() || global.Get("document").IsUndefined() {
		return
	}
	if process := global.Get("process"); process.Type() == js.TypeObject {
		if versions := process.Get("versions"); versions.Type() == js.TypeObject && versions.Get("node").Type() == js.TypeString {
			return
		}
	}
	panic(module + " is server-only. Use the API from browser code.")
}
