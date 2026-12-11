// Package motherduck captures the hosted databases declared by an archived project.
package motherduck

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	md "github.com/molecule-dev/molecule/go/bonds/database/motherduck"
	"github.com/molecule-dev/molecule/go/bonds/projectarchive/dumptool"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/projectarchive"
)

const Kind = "motherduck"
const partPrefix = "database/motherduck/"

var (
	ErrApproval  = errors.New("MotherDuck archive: restore requires an approved archive source")
	databaseName = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$`)
	settingName  = regexp.MustCompile(`^[a-z][a-z0-9_]*$`)
)

// Engine materializes a DuckDB export and imports it into the named catalog.
type Engine interface {
	Export(context.Context, string, string) error
	Import(context.Context, string, string) error
}

type Config struct {
	Databases func(context.Context, string) ([]string, error)
	Token     string `json:"-"`
	TokenEnv  string
	Settings  map[string]string `json:"-"`
	Engine    Engine
	MaxBytes  int64
	Timeout   time.Duration
	// ApproveRestore establishes that the archive is trusted before importing its SQL and parquet files.
	ApproveRestore func(context.Context, projectarchive.ExternalRestoreInput) error
}

func (Config) String() string     { return "MotherDuck archive configuration" }
func (c Config) GoString() string { return c.String() }

type Provider struct {
	config Config
	limit  dumptool.Limit
}

var _ projectarchive.ExternalStateProvider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	if config.Databases == nil {
		return nil, projectarchive.ErrInput
	}
	limit, err := (dumptool.Limit{MaxBytes: config.MaxBytes, Timeout: config.Timeout}).Resolve()
	if err != nil {
		return nil, err
	}
	if config.TokenEnv == "" {
		config.TokenEnv = md.DefaultTokenEnv
	}
	config.Settings = maps.Clone(config.Settings)
	for name := range config.Settings {
		if !settingName.MatchString(name) || strings.Contains(name, "token") || strings.Contains(name, "password") {
			return nil, projectarchive.ErrInput
		}
	}
	if config.Engine == nil {
		config.Engine = nativeEngine{
			options: md.Config{Token: config.Token, TokenEnv: config.TokenEnv, Settings: config.Settings},
			open:    func(ctx context.Context, cfg md.Config) (database.Pool, error) { return md.Open(ctx, cfg) },
		}
	}
	return &Provider{config: config, limit: limit}, nil
}

func (*Provider) Kind() string { return Kind }

func (p *Provider) names(ctx context.Context, project string) ([]string, error) {
	if strings.TrimSpace(project) == "" {
		return nil, projectarchive.ErrInput
	}
	names, err := p.config.Databases(ctx, project)
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if err != nil || names == nil || len(names) > 256 {
		return nil, projectarchive.ErrInput
	}
	result := make([]string, 0, len(names))
	used := make(map[string]bool, len(names))
	for _, name := range names {
		if len(name) > 3 && strings.EqualFold(name[:3], "md:") {
			name = name[3:]
		}
		canonical := strings.ToLower(name)
		if !databaseName.MatchString(name) || used[canonical] {
			return nil, projectarchive.ErrInput
		}
		used[canonical] = true
		result = append(result, name)
	}
	return result, nil
}

func artifact(database, file string) string {
	return partPrefix + dumptool.EncodeSegment(database) + "/" + file
}

func validFile(file string) bool {
	if !fs.ValidPath(file) || strings.ContainsAny(file, "\\:\x00\r\n") {
		return false
	}
	return file == "schema.sql" || file == "load.sql" || strings.HasSuffix(strings.ToLower(file), ".parquet")
}

func (p *Provider) Capture(ctx context.Context, input projectarchive.ExternalCaptureInput) (projectarchive.ExternalCapture, error) {
	ctx, cancel := context.WithTimeout(ctx, p.limit.Timeout)
	defer cancel()
	names, err := p.names(ctx, input.ProjectID)
	if err != nil {
		return projectarchive.ExternalCapture{}, err
	}
	captured := projectarchive.ExternalCapture{Parts: []projectarchive.Part{}, Records: []projectarchive.ExternalRecord{}}
	if len(names) == 0 {
		return captured, nil
	}
	if !filepath.IsAbs(input.WorkDir) {
		return projectarchive.ExternalCapture{}, projectarchive.ErrInput
	}
	root, err := os.MkdirTemp(input.WorkDir, "go-motherduck-capture-")
	if err != nil {
		return projectarchive.ExternalCapture{}, dumptool.ErrData
	}
	defer os.RemoveAll(root)
	remaining := p.limit.MaxBytes
	for _, name := range names {
		directory := filepath.Join(root, name)
		if err := p.config.Engine.Export(ctx, name, directory); err != nil {
			return projectarchive.ExternalCapture{}, operationError(ctx)
		}
		seen := map[string]bool{}
		err := filepath.WalkDir(directory, func(file string, entry fs.DirEntry, err error) error {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if err != nil {
				return dumptool.ErrData
			}
			if entry.IsDir() {
				return nil
			}
			relative, err := filepath.Rel(directory, file)
			relative = filepath.ToSlash(relative)
			if err != nil || !validFile(relative) || !entry.Type().IsRegular() || len(seen) >= 8192 {
				return dumptool.ErrData
			}
			content, err := readPart(file, remaining)
			if err != nil {
				return err
			}
			remaining -= int64(len(content))
			seen[relative] = true
			location, kind := artifact(name, relative), "database"
			captured.Parts = append(captured.Parts, projectarchive.Part{Path: location, Content: content, Kind: &kind,
				Meta: map[string]string{"engine": Kind, "database": name, "file": relative}})
			captured.Records = append(captured.Records, projectarchive.ExternalRecord{Kind: Kind, ID: name + ":" + relative, Part: location,
				Detail: map[string]projectarchive.DetailValue{"database": projectarchive.DetailString(name)}})
			return nil
		})
		if err != nil {
			return projectarchive.ExternalCapture{}, err
		}
		if !seen["schema.sql"] || !seen["load.sql"] {
			return projectarchive.ExternalCapture{}, dumptool.ErrData
		}
	}
	return captured, nil
}

func readPart(file string, remaining int64) ([]byte, error) {
	if remaining < 0 {
		return nil, dumptool.ErrTooLarge
	}
	info, err := os.Lstat(file)
	if err != nil || !info.Mode().IsRegular() || !filepath.IsAbs(file) {
		return nil, dumptool.ErrData
	}
	if info.Size() == 0 && (filepath.Base(file) == "schema.sql" || filepath.Base(file) == "load.sql") {
		return []byte{}, nil
	}
	opened, err := dumptool.OpenDump(file, remaining)
	if err != nil {
		return nil, err
	}
	defer opened.Close()
	data, err := io.ReadAll(io.LimitReader(opened, remaining+1))
	if int64(len(data)) > remaining {
		return nil, dumptool.ErrTooLarge
	}
	if err != nil || int64(len(data)) != info.Size() {
		return nil, dumptool.ErrData
	}
	return data, nil
}

func (p *Provider) Restore(ctx context.Context, input projectarchive.ExternalRestoreInput) error {
	ctx, cancel := context.WithTimeout(ctx, p.limit.Timeout)
	defer cancel()
	names, err := p.names(ctx, input.ProjectID)
	if err != nil {
		return err
	}
	if len(input.Records) == 0 && len(names) == 0 {
		return nil
	}
	if input.PartPath == nil || len(input.Records) > 8192*len(names) || len(input.Records) == 0 {
		return projectarchive.ErrInput
	}
	if p.config.ApproveRestore == nil || p.config.ApproveRestore(ctx, input) != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return ErrApproval
	}
	root, err := os.MkdirTemp("", "go-motherduck-restore-")
	if err != nil {
		return dumptool.ErrData
	}
	defer os.RemoveAll(root)
	grouped := make(map[string]map[string]bool, len(names))
	remaining := p.limit.MaxBytes
	for _, record := range input.Records {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		name, _ := record.Detail["database"].StringValue()
		file, ok := strings.CutPrefix(record.ID, name+":")
		if record.Kind != Kind || !slices.Contains(names, name) || !ok || !validFile(file) || record.Part != artifact(name, file) {
			return projectarchive.ErrInput
		}
		files := grouped[name]
		if files == nil {
			files = make(map[string]bool)
			grouped[name] = files
		}
		if files[file] {
			return projectarchive.ErrInput
		}
		files[file] = true
		original, err := input.PartPath(record.Part)
		if err != nil {
			return dumptool.ErrData
		}
		data, err := readPart(original, remaining)
		if err != nil {
			return err
		}
		remaining -= int64(len(data))
		out := filepath.Join(root, name, filepath.FromSlash(file))
		if os.MkdirAll(filepath.Dir(out), 0700) != nil || os.WriteFile(out, data, 0600) != nil {
			return dumptool.ErrData
		}
	}
	for _, name := range names {
		files := grouped[name]
		if !files["schema.sql"] || !files["load.sql"] {
			return dumptool.ErrData
		}
	}
	for _, name := range names {
		if err := p.config.Engine.Import(ctx, name, filepath.Join(root, name)); err != nil {
			return operationError(ctx)
		}
	}
	return nil
}

func operationError(ctx context.Context) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	return dumptool.ErrDriver
}

type nativeEngine struct {
	options md.Config
	open    func(context.Context, md.Config) (database.Pool, error)
}

func quotePath(directory string) string {
	return "'" + strings.ReplaceAll(filepath.ToSlash(directory), "'", "''") + "'"
}

func (engine nativeEngine) Export(ctx context.Context, database, directory string) error {
	options := engine.options
	options.ConnectionString = "md:" + database
	pool, err := engine.open(ctx, options)
	if err != nil {
		return err
	}
	defer pool.Close()
	_, err = pool.Exec(ctx, "EXPORT DATABASE "+quotePath(directory)+" (FORMAT PARQUET)")
	return err
}

func (engine nativeEngine) Import(ctx context.Context, database, directory string) error {
	options := engine.options
	options.ConnectionString = md.DefaultConnectionString
	pool, err := engine.open(ctx, options)
	if err != nil {
		return err
	}
	defer pool.Close()
	connection, err := pool.Connect(ctx)
	if err != nil {
		return err
	}
	defer connection.Close()
	identifier := `"` + strings.ReplaceAll(database, `"`, `""`) + `"`
	for _, query := range []string{"CREATE DATABASE IF NOT EXISTS " + identifier, "USE " + identifier, "IMPORT DATABASE " + quotePath(filepath.Clean(directory))} {
		if _, err := connection.Exec(ctx, query); err != nil {
			return err
		}
	}
	return nil
}
