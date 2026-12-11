//go:build js

package fly

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule deploy-rollout-fly") }
