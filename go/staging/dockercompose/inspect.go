package dockercompose

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/staging"
	"github.com/molecule-dev/molecule/go/utilities/stagingstate"
)

type ContainerStatus struct{ Service, State, Health string }

func Healthy(container *ContainerStatus) bool {
	return container != nil && (container.Health == "healthy" || container.Health == "" && container.State == "running")
}

func Status(container *ContainerStatus) string {
	if container == nil {
		return "not found"
	}
	if container.Health != "" {
		return container.Health
	}
	return container.State
}

func containers(output []byte) map[string]*ContainerStatus {
	result := make(map[string]*ContainerStatus)
	var array []ContainerStatus
	if json.Unmarshal(output, &array) == nil {
		for _, item := range array {
			result[item.Service] = &item
		}
		return result
	}
	for line := range bytes.SplitSeq(output, []byte{'\n'}) {
		var item ContainerStatus
		if json.Unmarshal(line, &item) == nil && item.Service != "" {
			result[item.Service] = &item
		}
	}
	return result
}

func (d *Driver) Health(ctx context.Context, env staging.Environment, config staging.Config) (staging.Health, error) {
	project, err := openProject(config)
	if err != nil {
		return staging.Health{}, err
	}
	output, err := d.command(ctx, project, env.Slug, 2*time.Minute, config.EnvOverrides, "ps", "--format", "json")
	if err != nil {
		if ctx.Err() != nil || !safeSlug.MatchString(env.Slug) {
			return staging.Health{}, err
		}
		return staging.Health{API: &staging.ServiceHealth{Status: "unreachable"}, App: &staging.ServiceHealth{Status: "unreachable"}}, nil
	}
	parsed := containers(output)
	api, app := parsed["api"], parsed["app"]
	result := staging.Health{API: &staging.ServiceHealth{Status: Status(api)}, Healthy: Healthy(api)}
	info, appErr := os.Stat(filepath.Join(project, "app", "package.json"))
	if app != nil || appErr == nil && info.Mode().IsRegular() {
		result.App = &staging.ServiceHealth{Status: Status(app)}
		result.Healthy = result.Healthy && Healthy(app)
	}
	return result, nil
}

func (d *Driver) Logs(ctx context.Context, env staging.Environment, config staging.Config, options staging.LogOptions) (staging.Logs, error) {
	if options.Follow {
		return staging.Logs{}, errors.New("staging compose: following logs requires a streaming interface")
	}
	if options.Service == "" {
		options.Service = staging.All
	}
	if options.Tail == 0 {
		options.Tail = 100
	}
	if options.Tail < 0 {
		return staging.Logs{}, errors.New("staging compose: log tail must be positive")
	}
	project, err := openProject(config)
	if err != nil {
		return staging.Logs{}, err
	}
	args := []string{"logs", "--tail", strconv.Itoa(options.Tail)}
	switch options.Service {
	case staging.All:
	case staging.API, staging.App:
		args = append(args, string(options.Service))
	default:
		return staging.Logs{}, errors.New("staging compose: unsupported log service")
	}
	output, err := d.command(ctx, project, env.Slug, 2*time.Minute, config.EnvOverrides, args...)
	if err != nil {
		return staging.Logs{}, err
	}
	return staging.Logs{Lines: stringLines(string(output)), Service: options.Service}, nil
}

func (d *Driver) List(ctx context.Context, config staging.Config) ([]staging.Environment, error) {
	project, err := openProject(config)
	if err != nil {
		return nil, err
	}
	root, err := os.OpenRoot(project)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	entries, err := fs.ReadDir(root.FS(), workDir)
	if errors.Is(err, fs.ErrNotExist) {
		return []staging.Environment{}, nil
	}
	if err != nil {
		return nil, err
	}
	store, err := stagingstate.Open(project)
	if err != nil {
		return nil, err
	}
	state, err := store.Load(ctx)
	if err != nil {
		return nil, err
	}
	result := []staging.Environment{}
	for _, entry := range entries {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if !entry.Type().IsRegular() || !strings.HasPrefix(entry.Name(), composePrefix) || !strings.HasSuffix(entry.Name(), ".yml") {
			continue
		}
		slug := strings.TrimSuffix(strings.TrimPrefix(entry.Name(), composePrefix), ".yml")
		if !safeSlug.MatchString(slug) {
			continue
		}
		value := staging.Environment{Slug: slug, Branch: slug, Type: staging.Staging, Name: "staging-" + slug, Driver: driverName}
		if known, exists := state.Environments[slug]; exists {
			value.Branch, value.CreatedAt, value.APIURL, value.AppURL, value.DriverMeta = known.Branch, known.CreatedAt, known.URLs.API, known.URLs.App, known.DriverMeta
		} else {
			content, err := root.ReadFile(filepath.Join(workDir, entry.Name()))
			if err != nil {
				return nil, err
			}
			for _, line := range stringLines(string(content)) {
				if branch, ok := strings.CutPrefix(line, "# Branch: "); ok && branch != "" {
					value.Branch = branch
				}
				if date, ok := strings.CutPrefix(line, "# Created: "); ok {
					value.CreatedAt = date
				}
			}
		}
		result = append(result, value)
	}
	return result, nil
}
