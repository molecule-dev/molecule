//go:build !unix

package aitools

import "os/exec"

func configureCommandProcessGroup(_ *exec.Cmd) {}

func terminateCommandProcessGroup(cmd *exec.Cmd, _ bool) {
	if cmd.Process == nil {
		return
	}
	_ = cmd.Process.Kill()
}
