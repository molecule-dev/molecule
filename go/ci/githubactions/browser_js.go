//go:build js && wasm

package githubactions

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule ci-github-actions") }
