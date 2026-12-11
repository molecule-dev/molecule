//go:build js && wasm

package moderationpipeline

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule ai-moderation-pipeline") }
