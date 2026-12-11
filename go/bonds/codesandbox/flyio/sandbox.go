package flyio

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"maps"
	"math"
	"net/http"
	"net/url"
	"path"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/molecule-dev/molecule/go/core/codesandbox"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

const (
	directExecMaxTimeout = 55 * time.Second
	directExecMaxCommand = 12 << 10
	spillChunkBytes      = 6000
	detachedMaxOutput    = 5 << 20
	spoolInitialChunk    = 128 << 10
	spoolMinChunk        = 16 << 10
)

type sandbox struct {
	provider *Provider
	app      string
	machine  string
}

var (
	_ codesandbox.Sandbox              = (*sandbox)(nil)
	_ codesandbox.LifecycleController  = (*sandbox)(nil)
	_ codesandbox.IdleActionController = (*sandbox)(nil)
	_ codesandbox.FileWatcher          = (*sandbox)(nil)
)

func (s *sandbox) ID() string   { return s.app + ":" + s.machine }
func (s *sandbox) path() string { return machinePath(s.app, s.machine) }

func (s *sandbox) PreviewURL(port int) (string, error) {
	if port < 1 || port > 65535 {
		return "", codesandbox.ErrInput
	}
	if tpl := s.provider.config.PreviewURLTemplate; tpl != "" {
		rendered := strings.ReplaceAll(tpl, "{app}", s.app)
		rendered = strings.ReplaceAll(rendered, "{machineId}", s.machine)
		rendered = strings.ReplaceAll(rendered, "{port}", strconv.Itoa(port))
		return rendered, nil
	}
	if s.provider.config.Public && port == s.provider.config.PreviewPort {
		return "https://" + s.app + ".fly.dev", nil
	}
	return "http://" + s.machine + ".vm." + s.app + ".internal:" + strconv.Itoa(port), nil
}

func (s *sandbox) OnFileChange(func(codesandbox.FileChangeEvent)) func() {
	// Fly Machines API has no filesystem watch channel; return a no-op unsubscribe matching TS.
	return func() {}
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

func (s *sandbox) Start(ctx context.Context) error {
	_, state, err := s.provider.entry(ctx, s.ID())
	if err != nil || state.Status == codesandbox.Running {
		return err
	}
	err = s.provider.request(ctx, http.MethodPost, s.path()+"/start", nil, nil, nil)
	if err != nil {
		body := strings.ToLower(apiErrorBody(err))
		if !(httpStatusOf(err) == http.StatusConflict || strings.Contains(body, "already started") || strings.Contains(body, "starting")) {
			return err
		}
	}
	return s.wait(ctx, "started")
}

func (s *sandbox) Stop(ctx context.Context) error {
	_, state, err := s.provider.entry(ctx, s.ID())
	if err != nil || state.Status == codesandbox.Stopped || state.Status == codesandbox.Sleeping {
		return err
	}
	return s.provider.request(ctx, http.MethodPost, s.path()+"/stop", nil, nil, nil)
}

func (s *sandbox) Sleep(ctx context.Context) error {
	_, state, err := s.provider.entry(ctx, s.ID())
	if err != nil || state.Status != codesandbox.Running {
		return err
	}
	if err := s.provider.request(ctx, http.MethodPost, s.path()+"/suspend", nil, nil, nil); err != nil {
		return err
	}
	return s.wait(ctx, "suspended")
}

func (s *sandbox) Wake(ctx context.Context) error {
	return s.Start(ctx)
}

func (s *sandbox) SetIdleAction(ctx context.Context, action codesandbox.IdleAction) error {
	if !action.Valid() {
		return codesandbox.ErrInput
	}
	_, _, item, err := s.provider.entryWithMachine(ctx, s.ID())
	if err != nil {
		return err
	}
	return s.provider.updateMachineIdleAndCommand(ctx, s, item, action, nil, true)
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
	if strings.TrimSpace(command) == "" || len(command) > 2<<20 || strings.ContainsRune(command, 0) || !validEnvironment(options.Environment) {
		return codesandbox.ExecResult{}, codesandbox.ErrInput
	}
	directory, err := workspace(options.Directory, true)
	if err != nil {
		return codesandbox.ExecResult{}, err
	}
	timeout := options.Timeout
	if timeout == 0 {
		timeout = 30 * time.Second
	}
	if timeout < time.Second || timeout > 30*time.Minute {
		return codesandbox.ExecResult{}, codesandbox.ErrInput
	}
	if timeout > directExecMaxTimeout {
		return s.execDetached(ctx, command, directory, options.Environment, timeout)
	}
	if len(command) > directExecMaxCommand {
		return s.execSpilledDirect(ctx, command, directory, options.Environment, timeout)
	}
	arguments := []string{"/bin/sh", "-c", `cd -- "$1" || exit 125; shift; exec env -- "$@"`, "molecule-fly-exec", directory}
	for _, key := range slices.Sorted(maps.Keys(options.Environment)) {
		arguments = append(arguments, key+"="+options.Environment[key])
	}
	arguments = append(arguments, "/bin/sh", "-lc", command)
	return s.raw(ctx, arguments, timeout)
}

func isTransientExecError(err error) bool {
	if errors.Is(err, codesandbox.ErrNotFound) {
		return true
	}
	if httpStatusOf(err) == http.StatusPreconditionFailed {
		body := strings.ToLower(apiErrorBody(err))
		return strings.Contains(body, "exec request failed") || strings.Contains(body, "machine not running") || body == ""
	}
	return false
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

	var output struct {
		Stdout string `json:"stdout"`
		Stderr string `json:"stderr"`
		Code   *int   `json:"exit_code"`
		Signal int    `json:"exit_signal"`
	}
	request := map[string]any{"command": arguments, "timeout": int(math.Ceil(timeout.Seconds()))}

	for attempt := 0; ; attempt++ {
		_, _, item, err := s.provider.entryWithMachine(work, s.ID())
		if err != nil {
			return codesandbox.ExecResult{}, err
		}
		err = s.provider.request(work, http.MethodPost, s.path()+"/exec", nil, request, &output)
		if err == nil {
			break
		}
		// Retry transient 412/404 only when Machine is still expected to be live/starting.
		liveState := item.State == "started" || item.State == "starting" || item.State == "replacing"
		if attempt >= 3 || !liveState || !isTransientExecError(err) {
			return codesandbox.ExecResult{}, err
		}
		timer := time.NewTimer(time.Duration(attempt+1) * 150 * time.Millisecond)
		select {
		case <-timer.C:
		case <-work.Done():
			timer.Stop()
			return codesandbox.ExecResult{}, work.Err()
		}
	}

	if output.Code == nil || *output.Code < 0 || output.Signal < 0 || len(output.Stdout)+len(output.Stderr) > 4<<20 {
		return codesandbox.ExecResult{}, codesandbox.ErrOutput
	}
	// Fly init can emit "Rejection([" when an exec is rejected internally despite returning exit 0.
	if strings.Contains(output.Stdout, "Rejection([") || strings.Contains(output.Stderr, "Rejection([") {
		return codesandbox.ExecResult{Stdout: output.Stdout, Stderr: output.Stderr, ExitCode: -1}, nil
	}
	exit := *output.Code
	if exit == 0 && output.Signal > 0 {
		exit = 128 + output.Signal
	}
	return codesandbox.ExecResult{Stdout: output.Stdout, Stderr: output.Stderr, ExitCode: exit}, nil
}

func (s *sandbox) spillScript(ctx context.Context, scriptPath, command string) error {
	raw := []byte(command)
	if _, err := s.raw(ctx, []string{"/bin/sh", "-c", "mkdir -p /tmp/.mol-exec && : > " + shellQuote(scriptPath)}, 15*time.Second); err != nil {
		return err
	}
	for offset := 0; offset < len(raw); offset += spillChunkBytes {
		encoded := base64.StdEncoding.EncodeToString(raw[offset:min(len(raw), offset+spillChunkBytes)])
		res, err := s.raw(ctx, []string{"/bin/sh", "-c", fmt.Sprintf("printf %%s %s | base64 -d >> %s", shellQuote(encoded), shellQuote(scriptPath))}, 20*time.Second)
		if err != nil {
			return err
		}
		if res.ExitCode != 0 {
			return codesandbox.ErrUpstream
		}
	}
	return nil
}

func (s *sandbox) execSpilledDirect(ctx context.Context, command, directory string, env map[string]string, timeout time.Duration) (codesandbox.ExecResult, error) {
	scriptPath := "/tmp/.mol-exec/" + uuid.NewString() + ".sh"
	if err := s.spillScript(ctx, scriptPath, command); err != nil {
		return codesandbox.ExecResult{}, err
	}
	defer func() {
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		defer cancel()
		_, _ = s.raw(cleanup, []string{"/bin/sh", "-c", "rm -f " + shellQuote(scriptPath)}, 10*time.Second)
	}()

	arguments := []string{"/bin/sh", "-c", `cd -- "$1" || exit 125; shift; exec env -- "$@"`, "molecule-fly-exec", directory}
	for _, key := range slices.Sorted(maps.Keys(env)) {
		arguments = append(arguments, key+"="+env[key])
	}
	arguments = append(arguments, "/bin/sh", "-l", scriptPath)
	return s.raw(ctx, arguments, timeout)
}

func (s *sandbox) execDetached(ctx context.Context, command, directory string, env map[string]string, timeout time.Duration) (codesandbox.ExecResult, error) {
	runID := uuid.NewString()
	base := "/tmp/.mol-exec/" + runID
	scriptPath := base + ".sh"
	outPath := base + ".out"
	errPath := base + ".err"
	rcPath := base + ".rc"
	pidPath := base + ".pid"

	if err := s.spillScript(ctx, scriptPath, command); err != nil {
		return codesandbox.ExecResult{}, err
	}
	defer func() {
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		defer cancel()
		_, _ = s.raw(cleanup, []string{"/bin/sh", "-c", fmt.Sprintf("rm -f %s %s %s %s %s", shellQuote(scriptPath), shellQuote(outPath), shellQuote(errPath), shellQuote(rcPath), shellQuote(pidPath))}, 10*time.Second)
	}()

	var envExports strings.Builder
	for _, key := range slices.Sorted(maps.Keys(env)) {
		envExports.WriteString("export ")
		envExports.WriteString(key)
		envExports.WriteByte('=')
		envExports.WriteString(shellQuote(env[key]))
		envExports.WriteString("; ")
	}
	launch := fmt.Sprintf(
		`nohup /bin/sh -c %s </dev/null >/dev/null 2>&1 & echo $! > %s; echo mol-exec-launched`,
		shellQuote(fmt.Sprintf(
			`cd -- %s || { echo 125 > %s; exit 125; }; %s /bin/sh -l %s > %s 2> %s; echo $? > %s`,
			shellQuote(directory), shellQuote(rcPath), envExports.String(), shellQuote(scriptPath),
			shellQuote(outPath), shellQuote(errPath), shellQuote(rcPath),
		)),
		shellQuote(pidPath),
	)
	res, err := s.raw(ctx, []string{"/bin/sh", "-c", launch}, 20*time.Second)
	if err != nil {
		return codesandbox.ExecResult{}, err
	}
	if res.ExitCode != 0 || !strings.Contains(res.Stdout, "mol-exec-launched") {
		return codesandbox.ExecResult{}, fmt.Errorf("%w: failed to launch detached exec", codesandbox.ErrUpstream)
	}

	deadline := time.Now().Add(timeout)
	exitCode := -1
	finished := false
	for time.Now().Before(deadline) {
		poll, pollErr := s.raw(ctx, []string{"/bin/sh", "-c", fmt.Sprintf("if [ -s %s ]; then printf 'DONE:'; cat %s; else printf 'RUN'; fi", shellQuote(rcPath), shellQuote(rcPath))}, 15*time.Second)
		if pollErr == nil && strings.HasPrefix(poll.Stdout, "DONE:") {
			if code, parseErr := strconv.Atoi(strings.TrimSpace(strings.TrimPrefix(poll.Stdout, "DONE:"))); parseErr == nil {
				exitCode = code
				finished = true
				break
			}
		}
		select {
		case <-ctx.Done():
			return codesandbox.ExecResult{}, ctx.Err()
		case <-time.After(100 * time.Millisecond):
		}
	}

	if !finished {
		// Kill timed-out detached process and return indeterminate -1 matching TS.
		_, _ = s.raw(context.WithoutCancel(ctx), []string{"/bin/sh", "-c", fmt.Sprintf("[ -s %s ] && kill -KILL $(cat %s) 2>/dev/null || true", shellQuote(pidPath), shellQuote(pidPath))}, 10*time.Second)
	}

	stdout, err := s.readSpoolFile(ctx, outPath)
	if err != nil {
		return codesandbox.ExecResult{}, err
	}
	stderr, err := s.readSpoolFile(ctx, errPath)
	if err != nil {
		return codesandbox.ExecResult{}, err
	}
	return codesandbox.ExecResult{Stdout: stdout, Stderr: stderr, ExitCode: exitCode}, nil
}

func (s *sandbox) readSpoolFile(ctx context.Context, filePath string) (string, error) {
	sizeRes, err := s.raw(ctx, []string{"/bin/sh", "-c", fmt.Sprintf("if [ -f %s ]; then wc -c < %s; else echo 0; fi", shellQuote(filePath), shellQuote(filePath))}, 15*time.Second)
	if err != nil {
		return "", err
	}
	total, err := strconv.Atoi(strings.TrimSpace(sizeRes.Stdout))
	if err != nil || total <= 0 {
		return "", nil
	}
	if total > detachedMaxOutput {
		total = detachedMaxOutput
	}
	var buf bytes.Buffer
	buf.Grow(total)
	chunk := spoolInitialChunk
	offset := 0
	for offset < total {
		want := min(chunk, total-offset)
		cmd := fmt.Sprintf("dd if=%s bs=1 skip=%d count=%d 2>/dev/null | base64 | tr -d '\\n'", shellQuote(filePath), offset, want)
		res, err := s.raw(ctx, []string{"/bin/sh", "-c", cmd}, 20*time.Second)
		if err != nil {
			return "", err
		}
		decoded, decErr := base64.StdEncoding.DecodeString(strings.TrimSpace(res.Stdout))
		if decErr != nil {
			if chunk > spoolMinChunk {
				chunk = max(spoolMinChunk, chunk/2)
				continue
			}
			return "", codesandbox.ErrOutput
		}
		if len(decoded) == 0 {
			break
		}
		if len(decoded) < want && chunk > spoolMinChunk {
			chunk = max(spoolMinChunk, chunk/2)
		}
		buf.Write(decoded)
		offset += len(decoded)
	}
	return buf.String(), nil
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
