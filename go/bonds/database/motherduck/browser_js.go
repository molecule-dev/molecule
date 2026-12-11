//go:build js

package motherduck

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule database-motherduck") }
