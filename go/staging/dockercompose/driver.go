package dockercompose

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/gofrs/flock"

	"github.com/molecule-dev/molecule/go/core/staging"
)

const workDir = ".molecule/staging"
const composePrefix = "docker-compose.staging-"
const driverName = "docker-compose"

type Runner func(context.Context, string, []string, map[string]string) ([]byte, error)

type Driver struct {
	run   Runner
	clock func() time.Time
}

var _ staging.Driver = (*Driver)(nil)

func New(runner Runner, clock func() time.Time) *Driver {
	if runner == nil {
		runner = runDocker
	}
	if clock == nil {
		clock = time.Now
	}
	return &Driver{runner, clock}
}

func (*Driver) Name() string { return driverName }

type cappedOutput struct{ bytes.Buffer }

func (out *cappedOutput) Write(data []byte) (int, error) {
	remaining := max(0, (8<<20)-out.Len())
	_, _ = out.Buffer.Write(data[:min(remaining, len(data))])
	return len(data), nil
}

func runDocker(ctx context.Context, directory string, args []string, variables map[string]string) ([]byte, error) {
	command := exec.CommandContext(ctx, "docker", args...)
	command.Dir = directory
	command.Env = append([]string(nil), command.Environ()...)
	for _, key := range slices.Sorted(maps.Keys(variables)) {
		command.Env = append(command.Env, key+"="+variables[key])
	}
	var output cappedOutput
	command.Stdout = &output
	if err := command.Run(); err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, fmt.Errorf("staging compose: Docker command failed: %w", err)
	}
	return output.Bytes(), nil
}

var versionPattern = regexp.MustCompile(`v?(\d+)\.(\d+)\.\d+`)

type Version struct{ Major, Minor int }

func ParseVersion(output string) (Version, bool) {
	values := versionPattern.FindStringSubmatch(output)
	if len(values) != 3 {
		return Version{}, false
	}
	major, err := strconv.Atoi(values[1])
	minor, other := strconv.Atoi(values[2])
	return Version{major, minor}, err == nil && other == nil
}

func (v Version) Sufficient() bool { return v.Major > 2 || v.Major == 2 && v.Minor >= 24 }

func FallbackPort(base int, slug string, width int) int {
	if width < 1 {
		width = 100
	}
	hash := uint32(0x811c9dc5)
	for _, unit := range utf16.Encode([]rune(slug)) {
		hash = (hash ^ uint32(unit)) * 0x01000193
	}
	return base + int(uint64(hash)%uint64(width))
}

func (d *Driver) CheckPrerequisites(ctx context.Context) (staging.Prerequisites, error) {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	missing := []string{}
	if _, err := d.run(ctx, "", []string{"--version"}, nil); err != nil {
		missing = append(missing, "docker")
	}
	out, err := d.run(ctx, "", []string{"compose", "version"}, nil)
	if ctx.Err() != nil {
		return staging.Prerequisites{}, ctx.Err()
	}
	if err != nil {
		missing = append(missing, "docker-compose")
	} else if version, ok := ParseVersion(string(out)); ok && !version.Sufficient() {
		missing = append(missing, fmt.Sprintf("docker-compose >= 2.24 (found %d.%d)", version.Major, version.Minor))
	}
	return staging.Prerequisites{Met: len(missing) == 0, Missing: missing}, nil
}

func composePath(slug string) string {
	return filepath.Join(workDir, composePrefix+slug+".yml")
}

func (d *Driver) command(ctx context.Context, project string, slug string, budget time.Duration, variables map[string]string, args ...string) ([]byte, error) {
	if !safeSlug.MatchString(slug) {
		return nil, errors.New("staging compose: invalid slug")
	}
	ctx, cancel := context.WithTimeout(ctx, budget)
	defer cancel()
	return d.run(ctx, project, append([]string{"compose", "-f", composePath(slug), "-p", "molecule-staging-" + slug}, args...), variables)
}

func openProject(config staging.Config) (string, error) {
	if config.ProjectPath == "" {
		return "", errors.New("staging compose: project directory required")
	}
	return filepath.Abs(config.ProjectPath)
}

func lockEnvironment(ctx context.Context, project, slug string, fn func(*os.Root) error) error {
	if !safeSlug.MatchString(slug) {
		return errors.New("staging compose: invalid slug")
	}
	root, err := os.OpenRoot(project)
	if err != nil {
		return err
	}
	defer root.Close()
	for _, dir := range []string{".molecule", workDir} {
		if err := root.Mkdir(dir, 0700); err != nil && !os.IsExist(err) {
			return err
		}
		info, err := root.Lstat(dir)
		if err != nil || !info.IsDir() {
			return errors.New("staging compose: metadata path must be a real directory")
		}
	}
	name := filepath.Join(workDir, slug+".lock")
	if info, err := root.Lstat(name); err == nil && !info.Mode().IsRegular() || err != nil && !os.IsNotExist(err) {
		return errors.New("staging compose: invalid lifecycle lock path")
	}
	lifecycle := flock.New(filepath.Join(project, name))
	defer lifecycle.Close()
	locked, err := lifecycle.TryLockContext(ctx, 20*time.Millisecond)
	if err != nil {
		return err
	}
	if !locked {
		return errors.New("staging compose: lifecycle lock unavailable")
	}
	return fn(root)
}

func stringLines(text string) []string {
	lines := strings.Split(text, "\n")
	return slices.DeleteFunc(lines, func(line string) bool { return line == "" })
}
