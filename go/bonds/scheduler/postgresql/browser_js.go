//go:build js

package postgresql

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule scheduler-postgresql") }
