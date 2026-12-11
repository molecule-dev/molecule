//go:build js

package stability

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule ai-image-generation-stability") }
