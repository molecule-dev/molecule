//go:build js

package bullmq

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule cron-bullmq") }
