package sprites

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/url"
	"path"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/molecule-dev/molecule/go/core/codesandbox"
	"github.com/molecule-dev/molecule/go/internal/sandboxarchive"
	fly "github.com/superfly/sprites-go"
)

type sandbox struct {
	provider *Provider
	name     string
	url      string
}

var (
	_ codesandbox.Sandbox             = (*sandbox)(nil)
	_ codesandbox.LifecycleController = (*sandbox)(nil)
	_ codesandbox.ResourceAdjuster    = (*sandbox)(nil)
	_ codesandbox.ArchiveImporter     = (*sandbox)(nil)
	_ codesandbox.FileWatcher         = (*sandbox)(nil)
)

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

func (*sandbox) Start(context.Context) error { return nil }
func (*sandbox) Stop(context.Context) error  { return nil }
func (*sandbox) Sleep(context.Context) error { return codesandbox.ErrUnsupported }
func (*sandbox) OnFileChange(func(codesandbox.FileChangeEvent)) func() {
	return func() {}
}

// SetResources updates the Sprite's memory limit via POST /v1/sprites/{name}/policy/resources.
// Rejects CPU, DiskMB, CPUKind, and PIDsLimit with ErrUnsupported instead of silently ignoring them.
func (s *sandbox) SetResources(ctx context.Context, limits codesandbox.ResourceLimits) error {
	if limits.CPU != 0 || limits.DiskMB != 0 || limits.CPUKind != "" || limits.PIDsLimit != 0 {
		return fmt.Errorf("%w: Sprites only supports runtime memory policy adjustments", codesandbox.ErrUnsupported)
	}
	if limits.MemoryMB <= 0 {
		return codesandbox.ErrInput
	}
	if err := s.ensureActive(ctx); err != nil {
		return err
	}
	payload := map[string]any{
		"memory": map[string]any{
			"limit_mb": limits.MemoryMB,
		},
	}
	return s.provider.request(ctx, http.MethodPost, s.path()+"/policy/resources", nil, payload, nil)
}

// ImportFiles sanitizes a tar archive, uploads it via the Filesystem API, and extracts it
// with ownership and privileged permission bits masked.
func (s *sandbox) ImportFiles(ctx context.Context, destination string, source io.Reader, options codesandbox.ArchiveOptions) error {
	dest, err := guestPath(destination, true)
	if err != nil || source == nil {
		return codesandbox.ErrInput
	}
	maxBytes := options.MaxBytes
	if maxBytes == 0 {
		maxBytes = 8 << 20
	}
	if maxBytes < 0 {
		return codesandbox.ErrInput
	}
	var buf bytes.Buffer
	if err := sandboxarchive.Sanitize(ctx, &buf, source, maxBytes); err != nil {
		return err
	}
	tmpPath := "/tmp/mol-import-" + uuid.NewString() + ".tar"
	query := fileQuery(tmpPath)
	query.Set("mode", "0600")
	query.Set("mkdirParents", "true")
	if _, err := s.files(ctx, http.MethodPut, "write", query, buf.Bytes()); err != nil {
		return err
	}
	defer func() {
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		defer cancel()
		_, _ = s.files(cleanup, http.MethodDelete, "delete", fileQuery(tmpPath), nil)
	}()

	quotedDest := "'" + strings.ReplaceAll(dest, "'", `'"'"'`) + "'"
	quotedTmp := "'" + strings.ReplaceAll(tmpPath, "'", `'"'"'`) + "'"
	cmd := fmt.Sprintf("mkdir -p %s && tar -xf %s -C %s --no-same-owner --no-same-permissions", quotedDest, quotedTmp, quotedDest)
	res, err := s.Exec(ctx, cmd, codesandbox.ExecOptions{Timeout: options.Timeout})
	if err != nil {
		return err
	}
	if res.ExitCode != 0 {
		return fmt.Errorf("%w: Sprite archive extract exited with %d: %s", codesandbox.ErrUpstream, res.ExitCode, strings.TrimSpace(res.Stderr))
	}
	return nil
}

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
	result, err := s.runSocket(work, binary, args, directory, environment.String())
	if work.Err() != nil {
		return codesandbox.ExecResult{}, work.Err()
	}
	return result, err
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
