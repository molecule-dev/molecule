//go:build js

package aiconversation

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule resource-ai-conversation") }
