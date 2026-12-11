//go:build js

package firmware

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule resource-firmware") }
