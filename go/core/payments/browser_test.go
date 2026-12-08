//go:build !js

package payments

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestBrowserImportGuard(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("Node is required to run the JavaScript WebAssembly fixture")
	}
	directory := t.TempDir()
	main := filepath.Join(directory, "main.go")
	wasm := filepath.Join(directory, "payment.wasm")
	if err := os.WriteFile(main, []byte(`package main
import _ "github.com/molecule-dev/molecule/go/core/payments"
func main() {}
`), 0600); err != nil {
		t.Fatal(err)
	}
	build := exec.CommandContext(t.Context(), "go", "build", "-o", wasm, main)
	build.Env = append(os.Environ(), "GOOS=js", "GOARCH=wasm", "CGO_ENABLED=0")
	if output, err := build.CombinedOutput(); err != nil {
		t.Fatalf("could not build payment WebAssembly fixture: %s", output)
	}
	const runner = `
const host = process;
const fs = require('node:fs');
globalThis.crypto ??= require('node:crypto').webcrypto;
require(host.argv[1]);
globalThis.window = {};
globalThis.document = {};
if (host.argv[3] === 'browser') globalThis.process = {};
const go = new Go();
go.exit = (code) => { host.exitCode = code; };
WebAssembly.instantiate(fs.readFileSync(host.argv[2]), go.importObject)
  .then(({ instance }) => go.run(instance))
  .catch(() => { host.exitCode = 1; });
`
	wasmExec := filepath.Join(runtime.GOROOT(), "lib", "wasm", "wasm_exec.js")
	for _, mode := range []string{"browser", "node"} {
		t.Run(mode, func(t *testing.T) {
			output, err := exec.CommandContext(t.Context(), node, "-e", runner, wasmExec, wasm, mode).CombinedOutput()
			const guardMessage = "molecule payments is server-only"
			if mode == "browser" {
				if err == nil || !strings.Contains(string(output), guardMessage) {
					t.Fatal("browser import was not rejected by the payments guard")
				}
			} else if err != nil {
				t.Fatalf("server-side WebAssembly import failed: %s", output)
			}
		})
	}
}
