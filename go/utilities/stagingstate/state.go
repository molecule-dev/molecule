// Package stagingstate persists branch deployment state and port reservations.
package stagingstate

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/gofrs/flock"

	"github.com/molecule-dev/molecule/go/core/staging"
)

const stateDirectory = ".molecule"
const stateFile = "staging.json"

var (
	ErrState               = errors.New("staging state: invalid state file")
	ErrPort                = errors.New("staging state: port already allocated")
	ErrSlug                = errors.New("staging state: invalid environment slug")
	ErrEnvironmentConflict = errors.New("staging state: slug belongs to a different branch or driver")
	validSlug              = regexp.MustCompile(`^[a-z0-9]+(?:-[a-z0-9]+)*$`)
)

type Status string

const (
	Running    Status = "running"
	Stopped    Status = "stopped"
	Error      Status = "error"
	Creating   Status = "creating"
	Destroying Status = "destroying"
)

type Ports struct {
	API int `json:"api,omitempty"`
	App int `json:"app,omitempty"`
	DB  int `json:"db,omitempty"`
}

type Record struct {
	Slug       string                     `json:"slug"`
	Branch     string                     `json:"branch"`
	Driver     string                     `json:"driver"`
	CreatedAt  string                     `json:"createdAt"`
	UpdatedAt  string                     `json:"updatedAt"`
	URLs       staging.URLs               `json:"urls"`
	Ports      Ports                      `json:"ports"`
	Status     Status                     `json:"status"`
	DriverMeta map[string]json.RawMessage `json:"driverMeta,omitempty"`
}

type State struct {
	Version      int               `json:"version"`
	Environments map[string]Record `json:"environments"`
}

type Store struct{ path string }

func Path(project string) string { return filepath.Join(project, stateDirectory, stateFile) }

func Open(project string) (*Store, error) {
	if project == "" {
		return nil, errors.New("staging state: project directory required")
	}
	path, err := filepath.Abs(Path(project))
	if err != nil {
		return nil, err
	}
	return &Store{path}, nil
}

func (s *Store) Load(ctx context.Context) (State, error) {
	if err := ctx.Err(); err != nil {
		return State{}, err
	}
	if info, err := os.Lstat(filepath.Dir(s.path)); err == nil && !info.IsDir() {
		return State{}, ErrState
	}
	if info, err := os.Lstat(s.path); err == nil && !info.Mode().IsRegular() {
		return State{}, ErrState
	}
	file, err := os.ReadFile(s.path)
	if errors.Is(err, fs.ErrNotExist) {
		return State{Version: 1, Environments: make(map[string]Record)}, nil
	}
	if err != nil {
		return State{}, err
	}
	var result State
	if err := json.Unmarshal(file, &result); err != nil || result.Version != 1 || result.Environments == nil {
		return State{}, ErrState
	}
	for slug, value := range result.Environments {
		if slug != value.Slug || !validSlug.MatchString(slug) {
			return State{}, ErrState
		}
	}
	return result, nil
}

func (s *Store) lock(ctx context.Context, change func() error) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	directory := filepath.Dir(s.path)
	if err := os.MkdirAll(directory, 0700); err != nil {
		return err
	}
	if info, err := os.Lstat(directory); err != nil || !info.IsDir() {
		return errors.New("staging state: metadata directory must be a real directory")
	}
	lockPath := s.path + ".lock"
	if info, err := os.Lstat(lockPath); err == nil && !info.Mode().IsRegular() || err != nil && !errors.Is(err, fs.ErrNotExist) {
		return errors.New("staging state: invalid deployment lock path")
	}
	lock := flock.New(lockPath)
	defer lock.Close()
	locked, err := lock.TryLockContext(ctx, 20*time.Millisecond)
	if err != nil {
		return err
	}
	if !locked {
		return errors.New("staging state: could not acquire deployment lock")
	}
	return change()
}

func (s *Store) write(state State) error {
	if state.Version != 1 || state.Environments == nil {
		return ErrState
	}
	if err := validatePorts(state.Environments); err != nil {
		return err
	}
	var encoded bytes.Buffer
	encoder := json.NewEncoder(&encoded)
	encoder.SetEscapeHTML(false)
	encoder.SetIndent("", "  ")
	if err := encoder.Encode(state); err != nil {
		return err
	}
	dir := filepath.Dir(s.path)
	file, err := os.CreateTemp(dir, ".go-staging-*.json")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	_, err = file.Write(encoded.Bytes())
	if err == nil {
		err = file.Sync()
	}
	if err = errors.Join(err, file.Close()); err != nil {
		return err
	}
	return os.Rename(file.Name(), s.path)
}

func validatePorts(records map[string]Record) error {
	used := make(map[int]bool)
	for slug, record := range records {
		if slug != record.Slug || !validSlug.MatchString(slug) {
			return ErrSlug
		}
		for _, port := range []int{record.Ports.API, record.Ports.App, record.Ports.DB} {
			if port != 0 {
				if port < 1 || port > 65535 || used[port] {
					return ErrPort
				}
				used[port] = true
			}
		}
	}
	return nil
}

func (s *Store) Save(ctx context.Context, state State) error {
	return s.lock(ctx, func() error { return s.write(state) })
}

func (s *Store) modify(ctx context.Context, transform func(State) error) error {
	return s.lock(ctx, func() error {
		state, err := s.Load(ctx)
		if err == nil {
			err = transform(state)
		}
		if err != nil {
			return err
		}
		return s.write(state)
	})
}

func (s *Store) Add(ctx context.Context, record Record) error {
	return s.modify(ctx, func(state State) error {
		state.Environments[record.Slug] = record
		return nil
	})
}

func (s *Store) Remove(ctx context.Context, slug string) error {
	return s.modify(ctx, func(state State) error {
		delete(state.Environments, slug)
		return nil
	})
}

func (s *Store) Get(ctx context.Context, slug string) (Record, bool, error) {
	state, err := s.Load(ctx)
	value, found := state.Environments[slug]
	return value, found, err
}

func (s *Store) List(ctx context.Context) ([]Record, error) {
	state, err := s.Load(ctx)
	if err != nil {
		return nil, err
	}
	values := make([]Record, 0, len(state.Environments))
	for _, item := range state.Environments {
		values = append(values, item)
	}
	slices.SortFunc(values, func(a, b Record) int {
		if byDate := strings.Compare(a.CreatedAt, b.CreatedAt); byDate != 0 {
			return byDate
		}
		return strings.Compare(a.Slug, b.Slug)
	})
	return values, nil
}
