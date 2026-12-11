package agentruntime

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
)

const nodeRelease = "22.23.4"

var errNodeInstall = errors.New("agent run: pinned Node.js installation failed")

// installNode stages only the verified runtime binary in the disposable guest.
func installNode(ctx context.Context, sandbox codesandbox.Sandbox, workspace string) (string, error) {
	result, err := checkedExec(ctx, sandbox, "uname -m", codesandbox.ExecOptions{Timeout: 10 * time.Second})
	if err != nil {
		return "", errNodeInstall
	}
	var target, digest string
	switch strings.TrimSpace(result.Stdout) {
	case "x86_64":
		target, digest = "x64", "1805bcd35e6815559bd2eb97db438d3fdb0eb3a5e6a977b7c1badca76337e9ce"
	case "aarch64":
		target, digest = "arm64", "6287aa46b6c375d816e63ae66d024fbbfd70404825aabdfdf898a970871d2f4b"
	default:
		return "", errNodeInstall
	}
	name := "node-v" + nodeRelease + "-linux-" + target
	archive := workspace + "/.go-node.tar.xz"
	directory := workspace + "/.go-node"
	address := "https://nodejs.org/dist/v" + nodeRelease + "/" + name + ".tar.xz"
	command := "mkdir -m 0700 -- " + quote(directory) +
		" && curl --proto '=https' --fail --silent --show-error --max-time 90 --output " + quote(archive) + " " + quote(address) +
		" && printf '%s  %s\\n' " + quote(digest) + " " + quote(archive) + " | sha256sum --check --status" +
		" && tar -xJf " + quote(archive) + " -C " + quote(directory) + " --strip-components=1 -- " + quote(name+"/bin/node")
	if _, err := checkedExec(ctx, sandbox, command, codesandbox.ExecOptions{Timeout: 2 * time.Minute}); err != nil {
		return "", errNodeInstall
	}
	return directory + "/bin/node", nil
}
