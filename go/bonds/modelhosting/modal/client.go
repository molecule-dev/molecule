package modal

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/modelhosting"
)

type Command struct {
	Binary      string
	Arguments   []string
	Directory   string
	Environment []string `json:"-"`
}

func (Command) String() string           { return "Modal CLI command" }
func (command Command) GoString() string { return command.String() }

type Runner func(context.Context, Command) ([]byte, error)

type appRow struct {
	ID        string `json:"app_id"`
	Name      string `json:"description"`
	State     string `json:"state"`
	CreatedAt string `json:"created_at"`
}

type boundedBuffer struct{ bytes.Buffer }

func (b *boundedBuffer) Write(data []byte) (int, error) {
	if len(data) > (8<<20)-b.Len() {
		return 0, modelhosting.ErrRemote
	}
	return b.Buffer.Write(data)
}

func defaultRunner(ctx context.Context, input Command) ([]byte, error) {
	command := exec.CommandContext(ctx, input.Binary, input.Arguments...)
	command.Dir = input.Directory
	command.Env = append([]string{"PATH=" + os.Getenv("PATH"), "LANG=C", "NO_COLOR=1", "PYTHONDONTWRITEBYTECODE=1"}, input.Environment...)
	command.Stderr = io.Discard
	var output boundedBuffer
	command.Stdout = &output
	if err := command.Run(); err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, modelhosting.ErrRemote
	}
	return output.Bytes(), nil
}

func (p *Provider) run(ctx context.Context, binary, directory string, arguments ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Minute)
	defer cancel()
	env := []string{"MODAL_TOKEN_ID=" + p.config.TokenID, "MODAL_TOKEN_SECRET=" + p.config.TokenSecret}
	if p.config.Environment != "" {
		env = append(env, "MODAL_ENVIRONMENT="+p.config.Environment)
	}
	output, err := p.config.Runner(ctx, Command{Binary: binary, Arguments: arguments, Directory: directory, Environment: env})
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if errors.Is(err, modelhosting.ErrMissing) {
			return nil, modelhosting.ErrMissing
		}
		return nil, modelhosting.ErrRemote
	}
	return output, nil
}

func (p *Provider) listApps(ctx context.Context) ([]appRow, error) {
	response, err := p.run(ctx, p.config.ModalBin, "", "app", "list", "--json")
	if err != nil {
		return nil, err
	}
	var rows []appRow
	if json.Unmarshal(response, &rows) != nil {
		return nil, modelhosting.ErrRemote
	}
	return rows, nil
}

func validToken(value string) bool {
	return value != "" && len(value) <= 4096 && !strings.ContainsAny(value, "\r\n\t\x00 ")
}
