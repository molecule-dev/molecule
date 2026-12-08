//go:build !unix

package pglite

import "os"

func publishDirectory(plan restorePlan) error {
	return os.Rename(plan.stage, plan.target)
}
