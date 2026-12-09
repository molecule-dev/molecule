//go:build js

package defaultrollout

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule deploy-rollout-default") }
