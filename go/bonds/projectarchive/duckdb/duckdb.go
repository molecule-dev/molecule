// Package duckdb captures declared DuckDB database files and their write-ahead logs.
package duckdb

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/molecule-dev/molecule/go/bonds/projectarchive/dumptool"
	"github.com/molecule-dev/molecule/go/core/projectarchive"
)

const Kind = "duckdb"
const walSuffix = ".wal"

type Config struct {
	DatabasePaths func(context.Context, string) ([]string, error)
	MaxFileBytes  int64
}

type Provider struct{ config Config }

var _ projectarchive.ExternalStateProvider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	if config.DatabasePaths == nil {
		return nil, projectarchive.ErrInput
	}
	limit, err := (dumptool.Limit{MaxBytes: config.MaxFileBytes}).Resolve()
	if err != nil {
		return nil, err
	}
	config.MaxFileBytes = limit.MaxBytes
	return &Provider{config}, nil
}

func (*Provider) Kind() string { return Kind }

func (p *Provider) resolve(ctx context.Context, project string) ([]string, error) {
	if strings.TrimSpace(project) == "" {
		return nil, projectarchive.ErrInput
	}
	paths, err := p.config.DatabasePaths(ctx, project)
	if err != nil || paths == nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, projectarchive.ErrInput
	}
	seen := map[string]bool{}
	for _, path := range paths {
		if !filepath.IsAbs(path) || filepath.Clean(path) != path || strings.ContainsAny(path, "\x00\r\n") || strings.HasSuffix(path, walSuffix) || seen[path] {
			return nil, projectarchive.ErrInput
		}
		seen[path] = true
	}
	return paths, nil
}

func member(path string) string { return "database/duckdb/" + dumptool.EncodeSegment(path) }

type fileSnapshot struct {
	path string
	info fs.FileInfo
}

func captureStat(path string, optional bool) (fileSnapshot, error) {
	info, err := os.Lstat(path)
	if optional && errors.Is(err, fs.ErrNotExist) {
		return fileSnapshot{path: path}, nil
	}
	if err != nil || !info.Mode().IsRegular() {
		return fileSnapshot{}, dumptool.ErrData
	}
	return fileSnapshot{path: path, info: info}, nil
}

func (f fileSnapshot) same(info fs.FileInfo) bool {
	return f.info != nil && info != nil && info.Mode().IsRegular() && os.SameFile(f.info, info) &&
		f.info.ModTime().Equal(info.ModTime()) && f.info.Size() == info.Size()
}

func (f fileSnapshot) stable() bool {
	info, err := os.Lstat(f.path)
	if f.info == nil {
		return errors.Is(err, fs.ErrNotExist)
	}
	return err == nil && f.same(info)
}

func (f fileSnapshot) bytes(max int64) ([]byte, error) {
	if f.info.Size() > max {
		return nil, dumptool.ErrTooLarge
	}
	file, err := os.Open(f.path)
	if err != nil {
		return nil, dumptool.ErrData
	}
	defer file.Close()
	current, err := file.Stat()
	if err != nil || !f.same(current) {
		return nil, dumptool.ErrData
	}
	data, err := io.ReadAll(io.LimitReader(file, max+1))
	if err != nil || int64(len(data)) != f.info.Size() {
		return nil, dumptool.ErrData
	}
	if !f.stable() {
		return nil, dumptool.ErrData
	}
	return data, nil
}

func (p *Provider) Capture(ctx context.Context, input projectarchive.ExternalCaptureInput) (projectarchive.ExternalCapture, error) {
	paths, err := p.resolve(ctx, input.ProjectID)
	if err != nil {
		return projectarchive.ExternalCapture{}, err
	}
	files := make([]fileSnapshot, 0, len(paths)*2)
	for _, path := range paths {
		parent := filepath.Dir(path)
		if resolved, err := filepath.EvalSymlinks(parent); err != nil || resolved != parent {
			return projectarchive.ExternalCapture{}, projectarchive.ErrInput
		}
		main, err := captureStat(path, false)
		if err != nil || main.info.Size() == 0 {
			return projectarchive.ExternalCapture{}, dumptool.ErrData
		}
		wal, err := captureStat(path+walSuffix, true)
		if err != nil {
			return projectarchive.ExternalCapture{}, err
		}
		files = append(files, main, wal)
	}
	result := projectarchive.ExternalCapture{Parts: []projectarchive.Part{}, Records: []projectarchive.ExternalRecord{}}
	for _, file := range files {
		if ctx.Err() != nil {
			return projectarchive.ExternalCapture{}, ctx.Err()
		}
		if file.info == nil {
			continue
		}
		data, err := file.bytes(p.config.MaxFileBytes)
		if err != nil {
			return projectarchive.ExternalCapture{}, err
		}
		label := "database"
		result.Parts = append(result.Parts, projectarchive.Part{Path: member(file.path), Content: data, Kind: &label, Meta: map[string]string{"engine": Kind, "source": file.path}})
		result.Records = append(result.Records, projectarchive.ExternalRecord{Kind: Kind, ID: file.path, Part: member(file.path)})
	}
	for _, file := range files {
		if !file.stable() {
			return projectarchive.ExternalCapture{}, dumptool.ErrData
		}
	}
	return result, nil
}

type copyPlan struct{ target, stage string }

func (p *Provider) Restore(ctx context.Context, input projectarchive.ExternalRestoreInput) error {
	paths, err := p.resolve(ctx, input.ProjectID)
	if err != nil {
		return err
	}
	if len(input.Records) == 0 {
		return nil
	}
	if input.PartPath == nil {
		return projectarchive.ErrInput
	}
	declared, seen := map[string]bool{}, map[string]bool{}
	for _, path := range paths {
		declared[path], declared[path+walSuffix] = true, true
	}
	for _, record := range input.Records {
		if !declared[record.ID] || seen[record.ID] || record.Kind != Kind || record.Part != member(record.ID) {
			return projectarchive.ErrInput
		}
		seen[record.ID] = true
	}
	for id := range seen {
		if main, wal := strings.CutSuffix(id, walSuffix); wal && !seen[main] {
			return projectarchive.ErrInput
		}
		if _, err := os.Lstat(id); !errors.Is(err, fs.ErrNotExist) {
			return projectarchive.ErrInput
		}
		if !strings.HasSuffix(id, walSuffix) && !seen[id+walSuffix] {
			if _, err := os.Lstat(id + walSuffix); !errors.Is(err, fs.ErrNotExist) {
				return projectarchive.ErrInput
			}
		}
	}
	copies := make([]copyPlan, 0, len(input.Records))
	defer func() {
		for _, copy := range copies {
			_ = os.Remove(copy.stage)
		}
	}()
	for _, record := range input.Records {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		path, err := input.PartPath(record.Part)
		if err != nil || !filepath.IsAbs(path) {
			return projectarchive.ErrInput
		}
		file, err := captureStat(path, false)
		if err != nil {
			return err
		}
		data, err := file.bytes(p.config.MaxFileBytes)
		if err != nil {
			return err
		}
		if len(data) == 0 && !strings.HasSuffix(record.ID, walSuffix) {
			return dumptool.ErrData
		}
		parent := filepath.Dir(record.ID)
		if err := os.MkdirAll(parent, 0700); err != nil {
			return dumptool.ErrData
		}
		if resolved, err := filepath.EvalSymlinks(parent); err != nil || resolved != parent {
			return projectarchive.ErrInput
		}
		stage, err := os.CreateTemp(parent, ".molecule-duckdb-*")
		if err != nil {
			return dumptool.ErrData
		}
		copies = append(copies, copyPlan{target: record.ID, stage: stage.Name()})
		_, writeErr := stage.Write(data)
		if err := stage.Close(); writeErr != nil || err != nil {
			return dumptool.ErrData
		}
	}
	// Publish WAL files before their databases so a newly opened database sees its matching WAL.
	slices.SortStableFunc(copies, func(a, b copyPlan) int {
		aWAL, bWAL := strings.HasSuffix(a.target, walSuffix), strings.HasSuffix(b.target, walSuffix)
		if aWAL == bWAL {
			return 0
		}
		if aWAL {
			return -1
		}
		return 1
	})
	for i, copy := range copies {
		if err := os.Link(copy.stage, copy.target); err != nil {
			for _, previous := range copies[:i] {
				staged, e1 := os.Lstat(previous.stage)
				linked, e2 := os.Lstat(previous.target)
				if e1 == nil && e2 == nil && os.SameFile(staged, linked) {
					_ = os.Remove(previous.target)
				}
			}
			return dumptool.ErrData
		}
	}
	return nil
}
