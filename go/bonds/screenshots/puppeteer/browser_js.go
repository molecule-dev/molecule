//go:build js && wasm

package puppeteer

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule screenshots-puppeteer") }
