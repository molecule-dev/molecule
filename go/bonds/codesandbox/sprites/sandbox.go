package sprites

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"maps"
	"net/http"
	"net/url"
	"path"
	"slices"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
	fly "github.com/superfly/sprites-go"
)

type sandbox struct {
	provider *Provider
	name     string
	url      string
}

var _ codesandbox.Sandbox = (*sandbox)(nil)

func (s *sandbox) ID() string   { return s.name }
func (s *sandbox) path() string { return "/v1/sprites/" + s.name }

func (s *sandbox) PreviewURL(port int) (string, error) {
	if port < 1 || port > 65535 {
		return "", codesandbox.ErrInput
	}
	if s.url == "" {
		return "", codesandbox.ErrUnsupported
	}
	preview, err := url.Parse(s.url)
	if err != nil || preview.Scheme != "https" || preview.User != nil || preview.Port() != "" || preview.RawQuery != "" ||
		preview.Fragment != "" || !strings.HasSuffix(preview.Hostname(), ".sprites.app") || preview.Path != "" && preview.Path != "/" {
		return "", codesandbox.ErrOutput
	}
	return preview.String(), nil
}

func (*sandbox) Sleep(context.Context) error { return codesandbox.ErrUnsupported }

func (s *sandbox) Wake(ctx context.Context) error {
	result, err := s.run(ctx, "true", nil, codesandbox.ExecOptions{Timeout: 10 * time.Second})
	if err != nil {
		return err
	}
	if result.ExitCode != 0 {
		return codesandbox.ErrUpstream
	}
	return nil
}

func (s *sandbox) KeepAlive(ctx context.Context, duration time.Duration) error {
	if duration <= 0 || duration > 30*24*time.Hour {
		return codesandbox.ErrInput
	}
	var item fly.SpriteInfo
	if err := s.provider.request(ctx, http.MethodGet, s.path(), nil, nil, &item); err != nil {
		return err
	}
	if row, ok := s.provider.descriptor(item); !ok || row.ID != s.name {
		return codesandbox.ErrNotFound
	}
	labels := slices.DeleteFunc(item.Labels, func(label string) bool { return strings.HasPrefix(label, expiryTag) })
	labels = append(labels, encode(expiryTag, time.Now().UTC().Add(duration).Format(time.RFC3339Nano)))
	return s.provider.request(ctx, http.MethodPut, s.path(), nil, fly.UpdateSpriteRequest{Labels: labels}, nil)
}

func guestPath(value string, acceptRoot bool) (string, error) {
	if value == "" && acceptRoot {
		return "/", nil
	}
	if value == "" || len(value) > 2048 || strings.ContainsAny(value, "\x00\r\n\\") {
		return "", codesandbox.ErrInput
	}
	for segment := range strings.SplitSeq(value, "/") {
		if segment == ".." {
			return "", codesandbox.ErrInput
		}
	}
	value = path.Join("/", value)
	if value == "/" && !acceptRoot {
		return "", codesandbox.ErrInput
	}
	return value, nil
}

func (s *sandbox) Exec(ctx context.Context, command string, options codesandbox.ExecOptions) (codesandbox.ExecResult, error) {
	if strings.TrimSpace(command) == "" || len(command) > 32<<10 || strings.ContainsRune(command, 0) {
		return codesandbox.ExecResult{}, codesandbox.ErrInput
	}
	return s.run(ctx, "/bin/sh", []string{"-c", command}, options)
}

type bounded struct {
	bytes.Buffer
	exceeded bool
}

func (w *bounded) Write(input []byte) (int, error) {
	if len(input) > (2<<20)-w.Len() {
		w.exceeded = true
		return 0, codesandbox.ErrOutput
	}
	return w.Buffer.Write(input)
}

func (s *sandbox) run(ctx context.Context, binary string, args []string, options codesandbox.ExecOptions) (codesandbox.ExecResult, error) {
	var result codesandbox.ExecResult
	if !validEnvironment(options.Environment) {
		return result, codesandbox.ErrInput
	}
	directory := options.Directory
	if directory != "" {
		var err error
		if directory, err = guestPath(directory, true); err != nil {
			return result, err
		}
	}
	timeout := options.Timeout
	if timeout == 0 {
		timeout = s.provider.config.Timeout
	}
	if timeout < time.Second || timeout > 30*time.Minute {
		return result, codesandbox.ErrInput
	}
	work, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	if err := s.ensureActive(work); err != nil {
		return result, err
	}
	var environment strings.Builder
	for _, key := range slices.Sorted(maps.Keys(options.Environment)) {
		environment.WriteString(key + " " + base64.StdEncoding.EncodeToString([]byte(options.Environment[key])) + "\n")
	}
	if environment.Len() > 256<<10 {
		return result, codesandbox.ErrInput
	}
	if len(options.Environment) != 0 {
		// The Sprites exec endpoint encodes command arguments and Env in
		// its WebSocket URL. Send environment values as stdin frames.
		args = append([]string{"-c", readEnvironment, "go-sprite-env", binary}, args...)
		binary = "/bin/sh"
	}
	command := s.provider.exec.Sprite(s.name).CommandContext(work, binary, args...)
	command.Dir = directory
	command.Env = []string{}
	if environment.Len() != 0 {
		command.Stdin = strings.NewReader(environment.String())
	}
	var stdout, stderr bounded
	command.Stdout, command.Stderr = &stdout, &stderr
	err := command.Run()
	if work.Err() != nil {
		return result, work.Err()
	}
	if stdout.exceeded || stderr.exceeded {
		return result, codesandbox.ErrOutput
	}
	var exit *fly.ExitError
	if err != nil && !errors.As(err, &exit) {
		return result, codesandbox.ErrUpstream
	}
	return codesandbox.ExecResult{Stdout: stdout.String(), Stderr: stderr.String(), ExitCode: command.ExitCode()}, nil
}

const readEnvironment = `while IFS=' ' read -r name encoded; do
  value=$(printf %s "$encoded" | base64 -d && printf x) || exit 125
  export "$name=${value%x}" || exit 125
done
exec "$@"`

func (s *sandbox) ensureActive(ctx context.Context) error {
	_, row, err := s.provider.entry(ctx, s.name)
	if err != nil {
		return err
	}
	if !row.EndsAt.IsZero() && !row.EndsAt.After(time.Now()) {
		return codesandbox.ErrNotFound
	}
	return nil
}

func (s *sandbox) apply(ctx context.Context, rules []NetworkRule) error {
	if len(rules) == 0 || !validRules(rules) {
		return codesandbox.ErrInput
	}
	endpoint := s.path() + "/policy/network"
	if err := s.provider.request(ctx, http.MethodPost, endpoint, nil, map[string]any{"rules": rules}, nil); err != nil {
		return err
	}
	var stored struct {
		Rules []NetworkRule `json:"rules"`
	}
	if err := s.provider.request(ctx, http.MethodGet, endpoint, nil, nil, &stored); err != nil {
		return err
	}
	if !slices.Equal(stored.Rules, rules) {
		return codesandbox.ErrUpstream
	}
	return nil
}

func (s *sandbox) files(ctx context.Context, method, route string, query url.Values, content []byte) ([]byte, error) {
	if err := s.ensureActive(ctx); err != nil {
		return nil, err
	}
	mime := ""
	if method == http.MethodPut {
		mime = "application/octet-stream"
	}
	output, err := s.provider.send(ctx, method, s.path()+"/fs/"+route, mime, query, content)
	if errors.Is(err, codesandbox.ErrNotFound) {
		return nil, codesandbox.ErrFileNotFound
	}
	return output, err
}

func fileQuery(name string) url.Values {
	return url.Values{"path": {name}, "workingDir": {"/"}}
}

func (s *sandbox) ReadFile(ctx context.Context, file string) ([]byte, error) {
	name, err := guestPath(file, false)
	if err != nil {
		return nil, err
	}
	data, err := s.files(ctx, http.MethodGet, "read", fileQuery(name), nil)
	if len(data) > 8<<20 {
		return nil, codesandbox.ErrOutput
	}
	return data, err
}

func (s *sandbox) WriteFile(ctx context.Context, file string, data []byte) error {
	name, err := guestPath(file, false)
	if err != nil || len(data) > 8<<20 {
		return codesandbox.ErrInput
	}
	query := fileQuery(name)
	query.Set("mode", "0600")
	query.Set("mkdirParents", "true")
	_, err = s.files(ctx, http.MethodPut, "write", query, data)
	return err
}

func (s *sandbox) DeleteFile(ctx context.Context, file string) error {
	name, err := guestPath(file, false)
	if err != nil {
		return err
	}
	_, err = s.files(ctx, http.MethodDelete, "delete", fileQuery(name), nil)
	return err
}

func (s *sandbox) ReadDir(ctx context.Context, folder string) ([]codesandbox.DirEntry, error) {
	name, err := guestPath(folder, true)
	if err != nil {
		return nil, err
	}
	data, err := s.files(ctx, http.MethodGet, "list", fileQuery(name), nil)
	if err != nil {
		return nil, err
	}
	var reply struct {
		Entries []struct {
			Name  string `json:"name"`
			IsDir bool   `json:"isDir"`
			Size  int64  `json:"size"`
		} `json:"entries"`
	}
	if json.Unmarshal(data, &reply) != nil || len(reply.Entries) > 4096 {
		return nil, codesandbox.ErrOutput
	}
	entries := make([]codesandbox.DirEntry, 0, len(reply.Entries))
	for _, item := range reply.Entries {
		if item.Name == "" || strings.ContainsAny(item.Name, "/\x00") || item.Size < 0 {
			return nil, codesandbox.ErrOutput
		}
		entries = append(entries, codesandbox.DirEntry{Name: item.Name, Directory: item.IsDir, Size: item.Size})
	}
	slices.SortFunc(entries, func(a, b codesandbox.DirEntry) int { return strings.Compare(a.Name, b.Name) })
	return entries, nil
}
