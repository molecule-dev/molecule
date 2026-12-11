//go:build js && wasm

package workflowengine

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule ai-workflow-engine") }
