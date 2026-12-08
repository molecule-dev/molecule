package flyio

import (
	"context"
	"encoding/base64"
	"errors"
	"maps"
	"math"
	"net/http"
	"net/url"
	"path"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

type sandbox struct {
	provider *Provider
	app      string
	machine  string
}

var _ codesandbox.Sandbox = (*sandbox)(nil)

func (s *sandbox) ID() string   { return s.app + ":" + s.machine }
func (s *sandbox) path() string { return machinePath(s.app, s.machine) }

func (s *sandbox) PreviewURL(port int) (string, error) {
	if port < 1 || port > 65535 {
		return "", codesandbox.ErrInput
	}
	if s.provider.config.Public && port == s.provider.config.PreviewPort {
		return "https://" + s.app + ".fly.dev", nil
	}
	return "http://" + s.machine + ".vm." + s.app + ".internal:" + strconv.Itoa(port), nil
}

func (s *sandbox) wait(ctx context.Context, state string) error {
	work, cancel := context.WithTimeout(ctx, s.provider.config.WaitTimeout)
	defer cancel()
	for {
		deadline, _ := work.Deadline()
		seconds := max(1, min(60, int(math.Ceil(time.Until(deadline).Seconds()))))
		query := url.Values{"state": {state}, "timeout": {strconv.Itoa(seconds)}}
		err := s.provider.request(work, http.MethodGet, s.path()+"/wait", query, nil, nil)
		if err == nil || work.Err() != nil {
			return err
		}
		var upstream *vendorwire.Failure
		if !errors.As(err, &upstream) || upstream.Status != http.StatusRequestTimeout {
			return err
		}
		timer := time.NewTimer(100 * time.Millisecond)
		select {
		case <-timer.C:
		case <-work.Done():
			timer.Stop()
			return work.Err()
		}
	}
}

func (s *sandbox) Sleep(ctx context.Context) error {
	_, state, err := s.provider.entry(ctx, s.ID())
	if err != nil || state.Status == codesandbox.Sleeping {
		return err
	}
	if err := s.provider.request(ctx, http.MethodPost, s.path()+"/suspend", nil, nil, nil); err != nil {
		return err
	}
	return s.wait(ctx, "suspended")
}

func (s *sandbox) Wake(ctx context.Context) error {
	_, state, err := s.provider.entry(ctx, s.ID())
	if err != nil || state.Status == codesandbox.Running {
		return err
	}
	if err := s.provider.request(ctx, http.MethodPost, s.path()+"/start", nil, nil, nil); err != nil {
		return err
	}
	return s.wait(ctx, "started")
}

func (*sandbox) KeepAlive(context.Context, time.Duration) error { return codesandbox.ErrUnsupported }

func workspace(raw string, allowRoot bool) (string, error) {
	if raw == "" && allowRoot {
		return "/workspace", nil
	}
	if raw == "" || len(raw) > 2048 || strings.ContainsAny(raw, "\x00\r\n\\") {
		return "", codesandbox.ErrInput
	}
	for segment := range strings.SplitSeq(raw, "/") {
		if segment == ".." {
			return "", codesandbox.ErrInput
		}
	}
	if !strings.HasPrefix(raw, "/") {
		raw = "/workspace/" + raw
	}
	name := path.Clean(raw)
	if allowRoot && name == "/workspace" || strings.HasPrefix(name, "/workspace/") {
		return name, nil
	}
	return "", codesandbox.ErrInput
}

func (s *sandbox) Exec(ctx context.Context, command string, options codesandbox.ExecOptions) (codesandbox.ExecResult, error) {
	if strings.TrimSpace(command) == "" || len(command) > 12<<10 || strings.ContainsRune(command, 0) || !validEnvironment(options.Environment) {
		return codesandbox.ExecResult{}, codesandbox.ErrInput
	}
	directory, err := workspace(options.Directory, true)
	if err != nil {
		return codesandbox.ExecResult{}, err
	}
	arguments := []string{"/bin/sh", "-c", `cd -- "$1" || exit 125; shift; exec env -- "$@"`, "molecule-fly-exec", directory}
	for _, key := range slices.Sorted(maps.Keys(options.Environment)) {
		arguments = append(arguments, key+"="+options.Environment[key])
	}
	arguments = append(arguments, "/bin/sh", "-lc", command)
	return s.raw(ctx, arguments, options.Timeout)
}

func (s *sandbox) raw(ctx context.Context, arguments []string, timeout time.Duration) (codesandbox.ExecResult, error) {
	if timeout == 0 {
		timeout = 30 * time.Second
	}
	if timeout < time.Second || timeout > 60*time.Second {
		return codesandbox.ExecResult{}, codesandbox.ErrInput
	}
	work, cancel := context.WithTimeout(ctx, timeout+10*time.Second)
	defer cancel()
	if _, _, err := s.provider.entry(work, s.ID()); err != nil {
		return codesandbox.ExecResult{}, err
	}
	var output struct {
		Stdout string `json:"stdout"`
		Stderr string `json:"stderr"`
		Code   *int   `json:"exit_code"`
		Signal int    `json:"exit_signal"`
	}
	request := map[string]any{"command": arguments, "timeout": int(math.Ceil(timeout.Seconds()))}
	if err := s.provider.request(work, http.MethodPost, s.path()+"/exec", nil, request, &output); err != nil {
		return codesandbox.ExecResult{}, err
	}
	if output.Code == nil || *output.Code < 0 || output.Signal < 0 || len(output.Stdout)+len(output.Stderr) > 4<<20 {
		return codesandbox.ExecResult{}, codesandbox.ErrOutput
	}
	exit := *output.Code
	if exit == 0 && output.Signal > 0 {
		exit = 128 + output.Signal
	}
	return codesandbox.ExecResult{Stdout: output.Stdout, Stderr: output.Stderr, ExitCode: exit}, nil
}

const resolved = `target=$(realpath -- "$1") || exit 44; case "$target" in /workspace|/workspace/*) ;; *) exit 45;; esac; `
const resolveParent = `parent=$(realpath -m -- "$(dirname -- "$1")") || exit 44; name=$(basename -- "$1"); case "$parent" in /workspace|/workspace/*) ;; *) exit 45;; esac; `

func (s *sandbox) file(ctx context.Context, command string, arguments ...string) (string, error) {
	result, err := s.raw(ctx, append([]string{"/bin/sh", "-c", command, "molecule-fly-files"}, arguments...), 30*time.Second)
	if err != nil {
		return "", err
	}
	switch result.ExitCode {
	case 0:
		return result.Stdout, nil
	case 44:
		return "", codesandbox.ErrFileNotFound
	case 45:
		return "", codesandbox.ErrInput
	case 46:
		return "", codesandbox.ErrOutput
	default:
		return "", codesandbox.ErrUpstream
	}
}

func (s *sandbox) ReadFile(ctx context.Context, raw string) ([]byte, error) {
	name, err := workspace(raw, false)
	if err != nil {
		return nil, err
	}
	output, err := s.file(ctx, resolved+`[ -f "$target" ] || exit 44; size=$(wc -c < "$target") || exit 44; [ "$size" -le 1048576 ] || exit 46; printf '%s\n' "$size"; base64 "$target"`, name)
	if err != nil {
		return nil, err
	}
	size, encoded, ok := strings.Cut(output, "\n")
	length, numberErr := strconv.Atoi(strings.TrimSpace(size))
	data, decodeErr := base64.StdEncoding.Strict().DecodeString(encoded)
	if !ok || numberErr != nil || decodeErr != nil || length != len(data) || len(data) > 1<<20 {
		return nil, codesandbox.ErrOutput
	}
	return data, nil
}

func (s *sandbox) WriteFile(ctx context.Context, raw string, data []byte) error {
	name, err := workspace(raw, false)
	if err != nil || len(data) > 1<<20 {
		return codesandbox.ErrInput
	}
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	staged, err := s.file(ctx, resolveParent+`mkdir -p -- "$parent" || exit 1; mktemp "$parent/.go-fly-write-XXXXXXXX"`, name)
	if err != nil {
		return err
	}
	staged = strings.TrimSpace(staged)
	if _, err := workspace(staged, false); err != nil || !strings.HasPrefix(path.Base(staged), ".go-fly-write-") {
		return codesandbox.ErrOutput
	}
	defer func() {
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		_, _ = s.file(cleanup, resolveParent+`rm -f -- "$parent/$name"`, staged)
	}()
	for start := 0; start < len(data); start += 6000 {
		encoded := base64.StdEncoding.EncodeToString(data[start:min(len(data), start+6000)])
		if _, err := s.file(ctx, resolved+`printf %s "$2" | base64 -d >> "$target"`, staged, encoded); err != nil {
			return err
		}
	}
	_, err = s.file(ctx, resolveParent+`source=$(realpath -- "$2") || exit 44; case "$source" in /workspace/*/.go-fly-write-*|/workspace/.go-fly-write-*) ;; *) exit 45;; esac; mv -T -- "$source" "$parent/$name"`, name, staged)
	return err
}

func (s *sandbox) ReadDir(ctx context.Context, raw string) ([]codesandbox.DirEntry, error) {
	name, err := workspace(raw, true)
	if err != nil {
		return nil, err
	}
	output, err := s.file(ctx, resolved+`[ -d "$target" ] || exit 44; find "$target" -mindepth 1 -maxdepth 1 -printf '%f\0%y\0%s\0'`, name)
	if err != nil {
		return nil, err
	}
	result := make([]codesandbox.DirEntry, 0)
	if output == "" {
		return result, nil
	}
	if !strings.HasSuffix(output, "\x00") {
		return nil, codesandbox.ErrOutput
	}
	fields := strings.Split(strings.TrimSuffix(output, "\x00"), "\x00")
	if len(fields)%3 != 0 || len(fields) > 12288 {
		return nil, codesandbox.ErrOutput
	}
	for i := 0; i < len(fields); i += 3 {
		size, err := strconv.ParseInt(fields[i+2], 10, 64)
		if err != nil || size < 0 || fields[i] == "" || strings.Contains(fields[i], "/") {
			return nil, codesandbox.ErrOutput
		}
		result = append(result, codesandbox.DirEntry{Name: fields[i], Directory: fields[i+1] == "d", Size: size})
	}
	slices.SortFunc(result, func(a, b codesandbox.DirEntry) int { return strings.Compare(a.Name, b.Name) })
	return result, nil
}

func (s *sandbox) DeleteFile(ctx context.Context, raw string) error {
	name, err := workspace(raw, false)
	if err != nil {
		return err
	}
	_, err = s.file(ctx, resolveParent+`rm -f -- "$parent/$name"`, name)
	return err
}
