// Package sqlite captures declared SQLite databases as portable SQL.
package sqlite

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"github.com/molecule-dev/molecule/go/bonds/projectarchive/dumptool"
	"github.com/molecule-dev/molecule/go/core/projectarchive"
)

const Kind = "sqlite"

type Config struct {
	DatabasePaths func(context.Context, string) ([]string, error)
	Run           dumptool.Runner
	Tool          string
	Limit         dumptool.Limit
}

type Provider struct{ config Config }

var _ projectarchive.ExternalStateProvider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	if config.DatabasePaths == nil {
		return nil, projectarchive.ErrInput
	}
	limit, err := config.Limit.Resolve()
	if err != nil {
		return nil, err
	}
	config.Limit = limit
	if config.Tool == "" {
		config.Tool = "sqlite3"
	}
	return &Provider{config: config}, nil
}

func (*Provider) Kind() string { return Kind }

func (p *Provider) paths(ctx context.Context, id string) ([]string, error) {
	if strings.TrimSpace(id) == "" {
		return nil, projectarchive.ErrInput
	}
	paths, err := p.config.DatabasePaths(ctx, id)
	if err != nil || paths == nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, projectarchive.ErrInput
	}
	seen := map[string]bool{}
	for _, path := range paths {
		if !filepath.IsAbs(path) || path != filepath.Clean(path) || strings.ContainsAny(path, "\x00\r\n") || seen[path] {
			return nil, projectarchive.ErrInput
		}
		dir := filepath.Dir(path)
		if resolved, err := filepath.EvalSymlinks(dir); err != nil || resolved != dir {
			return nil, projectarchive.ErrInput
		}
		seen[path] = true
	}
	return paths, nil
}

func member(path string) string {
	return "database/sqlite/" + dumptool.EncodeSegment(path) + ".sql"
}

func (p *Provider) Capture(ctx context.Context, input projectarchive.ExternalCaptureInput) (projectarchive.ExternalCapture, error) {
	if !filepath.IsAbs(input.WorkDir) {
		return projectarchive.ExternalCapture{}, projectarchive.ErrInput
	}
	paths, err := p.paths(ctx, input.ProjectID)
	if err != nil {
		return projectarchive.ExternalCapture{}, err
	}
	for _, path := range paths {
		info, err := os.Lstat(path)
		if err != nil || !info.Mode().IsRegular() {
			return projectarchive.ExternalCapture{}, dumptool.ErrData
		}
	}
	result := projectarchive.ExternalCapture{Parts: []projectarchive.Part{}, Records: []projectarchive.ExternalRecord{}}
	for _, path := range paths {
		command := dumptool.Invocation{Program: p.config.Tool, Directory: input.WorkDir,
			Args: []string{"-batch", "-bail", "-safe", "-readonly", "--", path, ".timeout 5000", ".dump"}}
		data, err := dumptool.Capture(ctx, p.config.Run, p.config.Limit, command)
		if err != nil {
			return projectarchive.ExternalCapture{}, err
		}
		kind := "database"
		result.Parts = append(result.Parts, projectarchive.Part{Path: member(path), Content: data, Kind: &kind, Meta: map[string]string{"engine": Kind, "source": path}})
		result.Records = append(result.Records, projectarchive.ExternalRecord{Kind: Kind, ID: path, Part: member(path)})
	}
	return result, nil
}

type restoreFile struct{ target, dump, stage string }

func (p *Provider) Restore(ctx context.Context, input projectarchive.ExternalRestoreInput) error {
	paths, err := p.paths(ctx, input.ProjectID)
	if err != nil {
		return err
	}
	if len(input.Records) == 0 {
		return nil
	}
	if input.PartPath == nil {
		return projectarchive.ErrInput
	}
	known, seen := map[string]bool{}, map[string]bool{}
	for _, p := range paths {
		known[p] = true
	}
	plan := make([]restoreFile, 0, len(input.Records))
	defer func() {
		for _, file := range plan {
			if file.stage != "" {
				_ = os.Remove(file.stage)
			}
		}
	}()
	for _, record := range input.Records {
		if !known[record.ID] || seen[record.ID] || record.Kind != Kind || record.Part != member(record.ID) {
			return projectarchive.ErrInput
		}
		for _, suffix := range []string{"", "-wal", "-shm", "-journal"} {
			if _, err := os.Lstat(record.ID + suffix); !errors.Is(err, fs.ErrNotExist) {
				return projectarchive.ErrInput
			}
		}
		dump, err := input.PartPath(record.Part)
		if err != nil {
			return projectarchive.ErrInput
		}
		file, err := dumptool.OpenDump(dump, p.config.Limit.MaxBytes)
		if err != nil {
			return err
		}
		if err := file.Close(); err != nil {
			return dumptool.ErrData
		}
		seen[record.ID] = true
		plan = append(plan, restoreFile{target: record.ID, dump: dump})
	}
	for i := range plan {
		if err := p.stage(ctx, &plan[i]); err != nil {
			return err
		}
	}
	for i, file := range plan {
		if err := os.Link(file.stage, file.target); err != nil {
			for _, published := range plan[:i] {
				old, e1 := os.Lstat(published.stage)
				new, e2 := os.Lstat(published.target)
				if e1 == nil && e2 == nil && os.SameFile(old, new) {
					_ = os.Remove(published.target)
				}
			}
			return dumptool.ErrData
		}
	}
	return nil
}

func (p *Provider) stage(ctx context.Context, file *restoreFile) error {
	stage, err := os.CreateTemp(filepath.Dir(file.target), ".molecule-sqlite-*")
	if err != nil {
		return dumptool.ErrData
	}
	file.stage = stage.Name()
	if err := stage.Close(); err != nil {
		return dumptool.ErrData
	}
	directory := filepath.Dir(file.target)
	command := dumptool.Invocation{Program: p.config.Tool, Directory: directory,
		Args: []string{"-batch", "-bail", "-safe", "--", file.stage}}
	if err := dumptool.Restore(ctx, p.config.Run, p.config.Limit, command, file.dump); err != nil {
		return err
	}
	command.Args = []string{"-batch", "-bail", "-safe", "-readonly", "--", file.stage, "PRAGMA quick_check"}
	check, err := dumptool.Capture(ctx, p.config.Run, p.config.Limit, command)
	if err != nil {
		return err
	}
	if strings.TrimSpace(string(check)) != "ok" {
		return dumptool.ErrData
	}
	return nil
}
