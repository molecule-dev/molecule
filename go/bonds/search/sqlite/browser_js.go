//go:build js

package sqlite

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule search-sqlite") }
