// Package pglite archives PGlite data directories using PGlite's own dump format.
package pglite

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/molecule-dev/molecule/go/bonds/projectarchive/dumptool"
	"github.com/molecule-dev/molecule/go/core/projectarchive"
)

const (
	Kind          = "pglite"
	DumpFormat    = "pglite-datadir-tar-gzip"
	MemoryDataDir = "memory://"
)

type Dump struct {
	Contents []byte
	Tables   map[string]string
	Version  string
}

// Engine snapshots the authoritative instance or a quiescent data directory.
// Load receives a validated uncompressed tar. An empty directory requests a
// fresh in-memory instance. Implementations close the instance before returning.
type Engine interface {
	Dump(ctx context.Context, directory string) (Dump, error)
	Load(ctx context.Context, directory string, contents []byte) (map[string]string, error)
}

type Config struct {
	DataDirs        func(context.Context, string) ([]string, error)
	Engine          Engine
	MaxDumpBytes    int64
	MaxDataDirBytes int64
}

type Provider struct{ config Config }

var _ projectarchive.ExternalStateProvider = (*Provider)(nil)
var scheme = regexp.MustCompile(`(?i)^[a-z][a-z0-9+.-]*://`)

func New(config Config) (*Provider, error) {
	if config.DataDirs == nil || config.Engine == nil {
		return nil, projectarchive.ErrInput
	}
	compressed, err := (dumptool.Limit{MaxBytes: config.MaxDumpBytes}).Resolve()
	if err != nil {
		return nil, err
	}
	config.MaxDumpBytes = compressed.MaxBytes
	if config.MaxDataDirBytes == 0 {
		config.MaxDataDirBytes = 2 << 30
	}
	if config.MaxDataDirBytes < 1 || config.MaxDataDirBytes > 4<<30 {
		return nil, projectarchive.ErrInput
	}
	return &Provider{config}, nil
}

func (*Provider) Kind() string { return Kind }

func (p *Provider) directories(ctx context.Context, projectID string) ([]string, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if strings.TrimSpace(projectID) == "" {
		return nil, projectarchive.ErrInput
	}
	raw, err := p.config.DataDirs(ctx, projectID)
	if err != nil || raw == nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, projectarchive.ErrInput
	}
	seen := map[string]bool{}
	directories := make([]string, 0, len(raw))
	for _, dir := range raw {
		if dir != MemoryDataDir {
			if strings.TrimSpace(dir) == "" || strings.ContainsAny(dir, "\x00\r\n") || scheme.MatchString(dir) {
				return nil, projectarchive.ErrInput
			}
			dir, err = filepath.Abs(dir)
			if err != nil || dir == filepath.Dir(dir) {
				return nil, projectarchive.ErrInput
			}
		}
		if seen[dir] {
			return nil, projectarchive.ErrInput
		}
		seen[dir] = true
		directories = append(directories, dir)
	}
	return directories, nil
}

func partName(dir string) string {
	return "database/pglite/" + dumptool.EncodeSegment(dir) + ".tar.gz"
}

func digest(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func dataDirectory(dir string) bool {
	resolved, err := filepath.EvalSymlinks(dir)
	if err != nil || resolved != dir {
		return false
	}
	info, err := os.Lstat(filepath.Join(dir, "PG_VERSION"))
	return err == nil && info.Mode().IsRegular()
}

func (p *Provider) Capture(ctx context.Context, input projectarchive.ExternalCaptureInput) (projectarchive.ExternalCapture, error) {
	directories, err := p.directories(ctx, input.ProjectID)
	if err != nil {
		return projectarchive.ExternalCapture{}, err
	}
	for _, dir := range directories {
		if dir != MemoryDataDir && !dataDirectory(dir) {
			return projectarchive.ExternalCapture{}, dumptool.ErrData
		}
	}
	result := projectarchive.ExternalCapture{Parts: []projectarchive.Part{}, Records: []projectarchive.ExternalRecord{}}
	for _, dir := range directories {
		if err := ctx.Err(); err != nil {
			return projectarchive.ExternalCapture{}, err
		}
		if dir == MemoryDataDir {
			detail := map[string]projectarchive.DetailValue{"durable": projectarchive.DetailBoolean(false)}
			result.Records = append(result.Records, projectarchive.ExternalRecord{Kind: Kind, ID: dir, Detail: detail})
			continue
		}
		dump, err := p.config.Engine.Dump(ctx, dir)
		if err != nil {
			return projectarchive.ExternalCapture{}, err
		}
		if int64(len(dump.Contents)) > p.config.MaxDumpBytes {
			return projectarchive.ExternalCapture{}, projectarchive.ErrTooLarge
		}
		content := bytes.Clone(dump.Contents)
		tables := maps.Clone(dump.Tables)
		raw, err := p.inflate(content)
		if err != nil {
			return projectarchive.ExternalCapture{}, err
		}
		actual, err := p.config.Engine.Load(ctx, "", raw)
		if err != nil {
			return projectarchive.ExternalCapture{}, err
		}
		if tables == nil || actual == nil || !maps.Equal(tables, actual) || dump.Version == "" {
			return projectarchive.ExternalCapture{}, dumptool.ErrData
		}
		name, hash, label := partName(dir), digest(content), "database"
		encodedCounts, err := json.Marshal(tables)
		if err != nil {
			return projectarchive.ExternalCapture{}, dumptool.ErrData
		}
		detail := map[string]projectarchive.DetailValue{
			"format": projectarchive.DetailString(DumpFormat), "sha256": projectarchive.DetailString(hash),
			"bytes": projectarchive.DetailNumber(float64(len(content))), "tables": projectarchive.DetailString(string(encodedCounts)),
			"postgresVersion": projectarchive.DetailString(dump.Version),
		}
		meta := map[string]string{"engine": Kind, "dataDir": dir, "format": DumpFormat, "sha256": hash}
		result.Parts = append(result.Parts, projectarchive.Part{Path: name, Content: content, Kind: &label, Meta: meta})
		result.Records = append(result.Records, projectarchive.ExternalRecord{Kind: Kind, ID: dir, Part: name, Detail: detail})
	}
	return result, nil
}

func (p *Provider) inflate(content []byte) ([]byte, error) {
	if int64(len(content)) > p.config.MaxDumpBytes {
		return nil, projectarchive.ErrTooLarge
	}
	compressed := bytes.NewReader(content)
	reader, err := gzip.NewReader(compressed)
	if err != nil {
		return nil, dumptool.ErrData
	}
	defer reader.Close()
	reader.Multistream(false)
	raw, err := io.ReadAll(io.LimitReader(reader, p.config.MaxDataDirBytes+1))
	if int64(len(raw)) > p.config.MaxDataDirBytes {
		return nil, projectarchive.ErrTooLarge
	}
	if err != nil || compressed.Len() != 0 || !validDataTar(raw) {
		return nil, dumptool.ErrData
	}
	return raw, nil
}

func validDataTar(data []byte) bool {
	raw := bytes.NewReader(data)
	reader := tar.NewReader(raw)
	seen := map[string]bool{}
	version := false
	rooted := false
	initialized := false
	for {
		entry, err := reader.Next()
		if err == io.EOF {
			return version && len(bytes.Trim(data[len(data)-raw.Len():], "\x00")) == 0
		}
		if err != nil && !errors.Is(err, tar.ErrInsecurePath) {
			return false
		}
		// PGlite writes leading slashes relative to its WASM data directory.
		// Validate those virtual paths without interpreting them as OS paths.
		name, absolute := strings.CutPrefix(entry.Name, "/")
		if initialized && absolute != rooted {
			return false
		}
		rooted, initialized = absolute, true
		name = strings.TrimSuffix(strings.TrimPrefix(name, "./"), "/")
		if name == "" || name == "." {
			if entry.Typeflag != tar.TypeDir {
				return false
			}
			continue
		}
		if name == ".." || strings.HasPrefix(name, "../") || strings.ContainsAny(name, "\\:\x00") ||
			path.IsAbs(name) || path.Clean(name) != name || seen[name] ||
			(entry.Typeflag != tar.TypeReg && entry.Typeflag != tar.TypeDir) {
			return false
		}
		if name == "PG_VERSION" {
			if entry.Typeflag != tar.TypeReg || entry.Size < 1 || entry.Size > 4 {
				return false
			}
			marker, err := io.ReadAll(reader)
			if err != nil || len(bytes.TrimRight(marker, "\n")) == 0 ||
				len(bytes.Trim(bytes.TrimRight(marker, "\n"), "0123456789")) != 0 {
				return false
			}
			version = true
		}
		seen[name] = true
	}
}

type restorePlan struct {
	target string
	raw    []byte
	tables map[string]string
	stage  string
}

func emptyTarget(dir string) bool {
	info, err := os.Lstat(dir)
	if errors.Is(err, fs.ErrNotExist) {
		return true
	}
	if err != nil || !info.IsDir() {
		return false
	}
	entries, err := os.ReadDir(dir)
	return err == nil && len(entries) == 0
}

func (p *Provider) restorePlan(record projectarchive.ExternalRecord, locate func(string) (string, error)) (restorePlan, error) {
	format, _ := record.Detail["format"].StringValue()
	hash, _ := record.Detail["sha256"].StringValue()
	size, _ := record.Detail["bytes"].Number()
	recorded, _ := record.Detail["tables"].StringValue()
	var tables map[string]string
	if locate == nil || record.Part != partName(record.ID) || format != DumpFormat || len(hash) != sha256.Size*2 ||
		size <= 0 || size > float64(p.config.MaxDumpBytes) || json.Unmarshal([]byte(recorded), &tables) != nil ||
		tables == nil || !emptyTarget(record.ID) {
		return restorePlan{}, projectarchive.ErrInput
	}
	filePath, err := locate(record.Part)
	if err != nil {
		return restorePlan{}, dumptool.ErrData
	}
	file, err := dumptool.OpenDump(filePath, p.config.MaxDumpBytes)
	if err != nil {
		return restorePlan{}, err
	}
	defer file.Close()
	content, err := io.ReadAll(io.LimitReader(file, p.config.MaxDumpBytes+1))
	if err != nil || float64(len(content)) != size || digest(content) != hash {
		return restorePlan{}, projectarchive.ErrArtifact
	}
	raw, err := p.inflate(content)
	return restorePlan{target: record.ID, raw: raw, tables: tables}, err
}

func (p *Provider) Restore(ctx context.Context, input projectarchive.ExternalRestoreInput) error {
	directories, err := p.directories(ctx, input.ProjectID)
	if err != nil {
		return err
	}
	declared := make(map[string]bool, len(directories))
	for _, dir := range directories {
		declared[dir] = true
	}
	plans := make([]restorePlan, 0, len(input.Records))
	for _, record := range input.Records {
		if record.Kind != Kind || !declared[record.ID] {
			return projectarchive.ErrInput
		}
		delete(declared, record.ID)
		if record.ID == MemoryDataDir {
			durable, ok := record.Detail["durable"].Boolean()
			if record.Part != "" || !ok || durable {
				return projectarchive.ErrInput
			}
			continue
		}
		plan, err := p.restorePlan(record, input.PartPath)
		if err != nil {
			return fmt.Errorf("validate PGlite snapshot: %w", err)
		}
		plans = append(plans, plan)
	}
	defer func() {
		for _, plan := range plans {
			if plan.stage != "" {
				_ = os.RemoveAll(plan.stage)
			}
		}
	}()
	for i := range plans {
		plan := &plans[i]
		if err := ctx.Err(); err != nil {
			return err
		}
		parent := filepath.Dir(plan.target)
		resolved, err := filepath.EvalSymlinks(parent)
		if err != nil || resolved != parent {
			return projectarchive.ErrInput
		}
		plan.stage, err = os.MkdirTemp(parent, ".molecule-pglite-*")
		if err != nil {
			return fmt.Errorf("stage PGlite snapshot: %w", dumptool.ErrData)
		}
		actual, err := p.config.Engine.Load(ctx, plan.stage, plan.raw)
		if err != nil {
			return fmt.Errorf("load staged PGlite snapshot: %w", err)
		}
		if actual == nil || !maps.Equal(plan.tables, actual) {
			return fmt.Errorf("verify restored PGlite table and sequence counts: %w", dumptool.ErrData)
		}
		if !dataDirectory(plan.stage) {
			return fmt.Errorf("verify restored PGlite data directory: %w", dumptool.ErrData)
		}
	}
	for _, plan := range plans {
		if err := ctx.Err(); err != nil {
			return err
		}
		if !emptyTarget(plan.target) || publishDirectory(plan) != nil {
			return fmt.Errorf("publish staged PGlite directory: %w", dumptool.ErrData)
		}
	}
	return nil
}
