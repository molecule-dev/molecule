//go:build unix

package pglite

import "syscall"

func publishDirectory(plan restorePlan) error {
	// The Unix kernel atomically replaces an empty destination directory and
	// refuses a populated directory. os.Rename refuses all existing directories.
	return syscall.Rename(plan.stage, plan.target)
}
