//go:build js

package workflowdb

import "github.com/molecule-dev/molecule/go/internal/serveronly"

func init() { serveronly.Guard("molecule workflow-database") }
