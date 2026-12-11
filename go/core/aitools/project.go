package aitools

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"unicode/utf8"

	"github.com/bmatcuk/doublestar/v4"
	"github.com/molecule-dev/molecule/go/core/ai"
)

const maxReadSize, maxReturn, maxBatch, maxWalkEntries = 5 << 20, 59_000, 25, 20_000

type ProjectOptions struct {
	// Secrets contains values owned by the application that must be masked on output.
	Secrets []string `json:"-"`
	// AllowWrites enables the scoped write_file and edit_file tools.
	AllowWrites bool
}

func (ProjectOptions) String() string          { return "project tool configuration" }
func (policy ProjectOptions) GoString() string { return policy.String() }

type Project struct {
	root        *os.Root
	path        string
	redact      *strings.Replacer
	allowWrites bool
	writeLock   sync.Mutex
}

func OpenProject(directory string, options ProjectOptions) (*Project, error) {
	if strings.TrimSpace(directory) == "" {
		return nil, ErrScope
	}
	name, err := filepath.Abs(directory)
	if err != nil {
		return nil, ErrScope
	}
	root, err := os.OpenRoot(name)
	if err != nil {
		return nil, ErrScope
	}
	secrets := slices.Clone(options.Secrets)
	slices.SortFunc(secrets, func(a, b string) int { return len(b) - len(a) })
	redactions := make([]string, 0, len(secrets)*2)
	for _, value := range secrets {
		if value != "" {
			redactions = append(redactions, value, "[REDACTED]"+strings.Repeat("\n[REDACTED]", strings.Count(value, "\n")))
		}
	}
	return &Project{root: root, path: name, redact: strings.NewReplacer(redactions...), allowWrites: options.AllowWrites}, nil
}

func (p *Project) Close() error { return p.root.Close() }

type File struct {
	Path       string `json:"path"`
	Content    string `json:"content,omitempty"`
	Offset     int    `json:"offset,omitempty"`
	Lines      int    `json:"lines,omitempty"`
	TotalLines int    `json:"totalLines,omitempty"`
	Error      string `json:"error,omitempty"`
}

type ReadOptions struct {
	Path   string   `json:"path,omitempty"`
	Paths  []string `json:"paths,omitempty"`
	Offset int      `json:"offset,omitempty"`
	Limit  int      `json:"limit,omitempty"`
}

type DirectoryEntry struct {
	Name string `json:"name"`
	Type string `json:"type"`
}

type Directory struct {
	Entries   []DirectoryEntry `json:"entries"`
	Truncated bool             `json:"truncated,omitempty"`
}

type Paths struct {
	Files     []string `json:"files"`
	Truncated bool     `json:"truncated,omitempty"`
}

type SearchOptions struct {
	Pattern string `json:"pattern"`
	Path    string `json:"path,omitempty"`
	Include string `json:"include,omitempty"`
	Context int    `json:"contextLines,omitempty"`
}

type Match struct {
	Path  string `json:"path"`
	Line  int    `json:"line"`
	Text  string `json:"text"`
	Match bool   `json:"match"`
}

type Matches struct {
	Matches   []Match `json:"matches"`
	Truncated bool    `json:"truncated,omitempty"`
}

func excluded(name string) bool {
	name = strings.ToLower(name)
	return name == ".git" || name == ".aws" || name == ".ssh" || name == "node_modules" ||
		name == ".env" || strings.HasPrefix(name, ".env.") || strings.HasSuffix(name, ".env") ||
		strings.HasSuffix(name, ".pem") || strings.HasSuffix(name, ".key")
}

func (p *Project) local(raw string) (string, error) {
	if strings.ContainsAny(raw, "\\\x00\r\n") {
		return "", ErrScope
	}
	if raw == "" || raw == "/" {
		return ".", nil
	}
	if filepath.IsAbs(raw) {
		var err error
		raw, err = filepath.Rel(p.path, filepath.Clean(raw))
		if err != nil {
			return "", ErrScope
		}
	}
	for _, component := range strings.Split(raw, "/") {
		if component == ".." || excluded(component) {
			return "", ErrScope
		}
	}
	name := filepath.Clean(raw)
	if !filepath.IsLocal(name) {
		return "", ErrScope
	}
	return name, nil
}

func (p *Project) scopedInfo(name string) (fs.FileInfo, error) {
	current := "."
	var info fs.FileInfo
	for _, component := range strings.Split(filepath.ToSlash(name), "/") {
		current = filepath.Join(current, component)
		var err error
		info, err = p.root.Lstat(current)
		if err != nil {
			return nil, ErrFile
		}
		if info.Mode()&fs.ModeSymlink != 0 {
			return nil, ErrScope
		}
	}
	return info, nil
}

// Text returns a bounded, redacted line range from a project file.
func (p *Project) Text(ctx context.Context, raw string, offset, limit int) (File, error) {
	name, err := p.local(raw)
	if err != nil || name == "." || limit < 0 {
		return File{}, ErrInput
	}
	content, err := p.read(ctx, name)
	if err != nil {
		return File{}, err
	}
	lines := strings.Split(strings.TrimSuffix(p.mask(content), "\n"), "\n")
	if content == "" {
		lines = nil
	}
	start := 0
	if offset < 0 {
		start = max(0, len(lines)+offset)
	} else if offset > 0 {
		start = min(len(lines), offset-1)
	}
	end := len(lines)
	if limit != 0 && limit < end-start {
		end = start + limit
	}
	result := File{Path: filepath.ToSlash(name), Offset: start + 1, TotalLines: len(lines)}
	selected := strings.Join(lines[start:end], "\n")
	if size, _ := json.Marshal(selected); len(size) > maxReturn {
		result.Error = "select a smaller range using offset and limit"
		return result, nil
	}
	result.Content, result.Lines = selected, end-start
	return result, nil
}

func (p *Project) Read(ctx context.Context, options ReadOptions) (any, error) {
	if (options.Path == "") == (len(options.Paths) == 0) || len(options.Paths) > maxBatch {
		return nil, ErrInput
	}
	if options.Path != "" {
		return p.Text(ctx, options.Path, options.Offset, options.Limit)
	}
	if options.Offset != 0 || options.Limit != 0 {
		return nil, ErrInput
	}
	files := make([]File, 0, len(options.Paths))
	remaining := maxReturn
	for _, raw := range options.Paths {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		name, pathErr := p.local(raw)
		if pathErr != nil {
			files = append(files, File{Error: ErrScope.Error()})
			continue
		}
		file, err := p.Text(ctx, name, 0, 0)
		if err != nil {
			file = File{Path: filepath.ToSlash(name), Error: err.Error()}
		}
		serialized, _ := json.Marshal(file)
		if len(serialized) > remaining {
			file = File{Path: filepath.ToSlash(name), Error: "not returned: call the tool for this file separately"}
		} else {
			remaining -= len(serialized)
		}
		files = append(files, file)
	}
	return struct {
		Files []File `json:"files"`
	}{files}, nil
}

var secretAssignments = regexp.MustCompile(`(?im)(\b(?:[\w-]*[-_])?(?:api[-_]?key|password|access[-_]?token|client[-_]?secret|jwt[-_]?secret|private[-_]?key)\b["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)`)
var privateKey = regexp.MustCompile(`(?s)-----BEGIN [A-Z ]*PRIVATE KEY-----.*?-----END [A-Z ]*PRIVATE KEY-----`)
var bearer = regexp.MustCompile(`(?i)\bBearer\s+[a-z0-9._~+/=-]+`)

func (p *Project) mask(raw string) string {
	text := p.redact.Replace(raw)
	text = privateKey.ReplaceAllStringFunc(text, func(key string) string {
		return "[REDACTED]" + strings.Repeat("\n[REDACTED]", strings.Count(key, "\n"))
	})
	text = secretAssignments.ReplaceAllString(text, `${1}[REDACTED]`)
	text = bearer.ReplaceAllStringFunc(text, func(match string) string {
		return "Bearer [REDACTED]" + strings.Repeat("\n[REDACTED]", strings.Count(match, "\n"))
	})
	return strings.Map(func(char rune) rune {
		if char < 32 && char != '\n' && char != '\r' && char != '\t' || char == 127 {
			return -1
		}
		return char
	}, text)
}

func (p *Project) read(ctx context.Context, name string) (string, error) {
	if ctx.Err() != nil {
		return "", ctx.Err()
	}
	expected, err := p.scopedInfo(name)
	if err != nil {
		return "", err
	}
	if !expected.Mode().IsRegular() || expected.Size() > maxReadSize {
		return "", ErrFile
	}
	file, err := p.root.Open(name)
	if err != nil {
		return "", ErrFile
	}
	defer file.Close()
	actual, err := file.Stat()
	if err != nil || !os.SameFile(expected, actual) {
		return "", ErrScope
	}
	data, err := io.ReadAll(io.LimitReader(file, maxReadSize+1))
	if err != nil || len(data) > maxReadSize || bytes.IndexByte(data, 0) >= 0 || !utf8.Valid(data) {
		return "", ErrFile
	}
	return string(data), nil
}

func (p *Project) List(ctx context.Context, raw string) (Directory, error) {
	if ctx.Err() != nil {
		return Directory{}, ctx.Err()
	}
	name, err := p.local(raw)
	if err != nil {
		return Directory{}, err
	}
	info, err := p.scopedInfo(name)
	if err != nil || !info.IsDir() {
		return Directory{}, ErrFile
	}
	file, err := p.root.Open(name)
	if err != nil {
		return Directory{}, ErrFile
	}
	defer file.Close()
	actual, err := file.Stat()
	if err != nil || !os.SameFile(info, actual) {
		return Directory{}, ErrScope
	}
	entries, err := file.ReadDir(1001)
	if err != nil && !errors.Is(err, io.EOF) {
		return Directory{}, ErrFile
	}
	slices.SortFunc(entries, func(a, b fs.DirEntry) int { return strings.Compare(a.Name(), b.Name()) })
	result := Directory{Entries: []DirectoryEntry{}, Truncated: len(entries) > 1000}
	for _, entry := range entries[:min(len(entries), 1000)] {
		if excluded(entry.Name()) || entry.Type()&fs.ModeSymlink != 0 {
			continue
		}
		kind := "file"
		if entry.IsDir() {
			kind = "directory"
		}
		result.Entries = append(result.Entries, DirectoryEntry{p.mask(entry.Name()), kind})
	}
	return result, nil
}

var stopWalk = errors.New("project result limit reached")

func (p *Project) walk(ctx context.Context, dir string, visit func(string) error) (bool, error) {
	root, err := p.local(dir)
	if err != nil {
		return false, err
	}
	if _, err := p.scopedInfo(root); err != nil {
		return false, err
	}
	count := 0
	err = fs.WalkDir(p.root.FS(), filepath.ToSlash(root), func(name string, entry fs.DirEntry, openErr error) error {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if openErr != nil {
			return ErrFile
		}
		count++
		if count > maxWalkEntries {
			return stopWalk
		}
		if excluded(entry.Name()) {
			if entry.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		if entry.Type().IsRegular() {
			return visit(name)
		}
		return nil
	})
	if errors.Is(err, stopWalk) {
		return true, nil
	}
	return false, err
}

func glob(pattern string) (func(string) bool, error) {
	if pattern == "" || len(pattern) > 256 || strings.ContainsAny(pattern, "\x00\r\n\\") || strings.Count(pattern, ",") > 15 ||
		strings.Count(pattern, "{") > 1 || !doublestar.ValidatePattern(pattern) {
		return nil, ErrInput
	}
	return func(name string) bool {
		if !strings.Contains(pattern, "/") {
			name = path.Base(name)
		}
		return doublestar.MatchUnvalidated(pattern, name)
	}, nil
}

func (p *Project) Find(ctx context.Context, dir, pattern string) (Paths, error) {
	match, err := glob(pattern)
	if err != nil {
		return Paths{}, err
	}
	result := Paths{Files: []string{}}
	result.Truncated, err = p.walk(ctx, dir, func(name string) error {
		if match(name) {
			if len(result.Files) == 100 {
				return stopWalk
			}
			result.Files = append(result.Files, p.mask(name))
		}
		return nil
	})
	return result, err
}

func (p *Project) Search(ctx context.Context, options SearchOptions) (Matches, error) {
	if options.Pattern == "" || len(options.Pattern) > 2048 || options.Context < 0 || options.Context > 40 {
		return Matches{}, ErrInput
	}
	include := func(string) bool { return true }
	if options.Include != "" {
		var err error
		include, err = glob(options.Include)
		if err != nil {
			return Matches{}, err
		}
	}
	pattern, err := regexp.Compile(options.Pattern)
	if err != nil {
		pattern = regexp.MustCompile(regexp.QuoteMeta(options.Pattern))
	}
	result := Matches{Matches: []Match{}}
	total, remaining, scanned := 0, maxReturn, 0
	result.Truncated, err = p.walk(ctx, options.Path, func(name string) error {
		if !include(name) {
			return nil
		}
		content, err := p.read(ctx, name)
		if err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			return nil
		}
		scanned += len(content)
		if scanned > 32<<20 {
			return stopWalk
		}
		lines := strings.Split(p.mask(strings.TrimSuffix(content, "\n")), "\n")
		selected := make(map[int]bool)
		limited := false
		for index, line := range lines {
			if pattern.MatchString(line) {
				if total == 50 {
					limited = true
					break
				}
				total++
				for neighbor := max(0, index-options.Context); neighbor <= min(index+options.Context, len(lines)-1); neighbor++ {
					selected[neighbor] = neighbor == index || selected[neighbor]
				}
			}
		}
		for index, line := range lines {
			matched, selected := selected[index]
			if selected {
				file := p.mask(name)
				value := Match{file, index + 1, trimUTF8(line, 2000), matched}
				size, _ := json.Marshal(value)
				remaining -= len(size)
				if remaining < 0 {
					return stopWalk
				}
				result.Matches = append(result.Matches, value)
			}
		}
		if limited {
			return stopWalk
		}
		return nil
	})
	return result, err
}

// Tools returns the scoped project capabilities. The caller controls which
// schemas are available to the model for the current request.
func (p *Project) Tools() []Tool {
	type selection struct{ Path, Pattern string }
	tools := []Tool{
		bind("list_files", "List files and directories under a project path.", `{"type":"object","properties":{"path":{"type":"string"}},"additionalProperties":false}`,
			func(ctx context.Context, input struct{ Path string }) (Directory, error) {
				return p.List(ctx, input.Path)
			}),
		bind("read_file", "Read one file or a bounded batch of project files.", `{"type":"object","properties":{"path":{"type":"string"},"paths":{"type":"array","items":{"type":"string"},"maxItems":25},"offset":{"type":"integer"},"limit":{"type":"integer","minimum":0}},"additionalProperties":false}`, p.Read),
		bind("search_files", "Find matching text and line context in project files.", `{"type":"object","properties":{"pattern":{"type":"string"},"path":{"type":"string"},"include":{"type":"string"},"contextLines":{"type":"integer","minimum":0,"maximum":40}},"required":["pattern"],"additionalProperties":false}`, p.Search),
		bind("find_files", "Find project files by name or glob.", `{"type":"object","properties":{"path":{"type":"string"},"pattern":{"type":"string"}},"required":["pattern"],"additionalProperties":false}`,
			func(ctx context.Context, input selection) (Paths, error) {
				return p.Find(ctx, input.Path, input.Pattern)
			}),
	}
	if p.allowWrites {
		tools = append(tools, p.writeTools()...)
	}
	return tools
}

func bind[T, R any](name, description, schema string, fn func(context.Context, T) (R, error)) Tool {
	var declared ToolParameters
	schemaErr := json.Unmarshal([]byte(schema), &declared)
	return Tool{Schema: ai.Tool{Name: name, Description: description, Schema: json.RawMessage(schema)},
		Run: func(ctx context.Context, raw json.RawMessage) (any, error) {
			raw = bytes.TrimSpace(raw)
			if schemaErr != nil || len(raw) == 0 || raw[0] != '{' {
				return nil, ErrInput
			}
			values, err := NormalizeToolInput(declared, raw)
			if err != nil {
				return nil, err
			}
			if len(values.Missing) != 0 {
				return nil, missingParameters(name, declared, values.Missing)
			}
			for _, alias := range values.Aliased {
				delete(values.Input, alias.From)
			}
			encoded, err := json.Marshal(values.Input)
			if err != nil {
				return nil, ErrInput
			}
			var input T
			if parse(encoded, &input) != nil {
				return nil, ErrInput
			}
			return fn(ctx, input)
		}}
}
