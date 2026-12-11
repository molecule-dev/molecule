//go:build js && wasm

package activityfeed

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule resource-activity-feed") }
