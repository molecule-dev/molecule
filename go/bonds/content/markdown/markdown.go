// Package markdown reads Markdown files with YAML front matter.
package markdown

import (
	"context"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"

	"github.com/molecule-dev/molecule/go/core/content"
)

var slugPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9-]*$`)

type Config struct {
	Extensions       []string
	Recursive        *bool
	SlugFromFilename bool
	DraftField       string
	DateField        string
}

type Provider struct {
	extensions            []string
	recursive             bool
	filenameSlug          bool
	draftField, dateField string
}

var _ content.Provider = (*Provider)(nil)

func New(config Config) *Provider {
	extensions := []string{".md", ".markdown"}
	if config.Extensions != nil {
		extensions = slices.Clone(config.Extensions)
	}
	for i, extension := range extensions {
		extensions[i] = strings.ToLower(extension)
	}
	if config.DraftField == "" {
		config.DraftField = "draft"
	}
	if config.DateField == "" {
		config.DateField = "date"
	}
	return &Provider{extensions: extensions, recursive: config.Recursive == nil || *config.Recursive, filenameSlug: config.SlugFromFilename,
		draftField: config.DraftField, dateField: config.DateField}
}

func (*Provider) Name() string { return "markdown" }

func invalid(path, reason string, line int) error {
	return &content.ValidationError{Path: path, Reason: reason, Line: line}
}

func (p *Provider) Parse(input content.Source, options content.Options) (content.Record, error) {
	yaml, body, err := splitFrontMatter(input.Text, input.Path)
	if err != nil {
		return content.Record{}, err
	}
	fields, err := parseFrontMatter(yaml, input.Path)
	if err != nil {
		return content.Record{}, err
	}
	for _, field := range options.RequiredFields {
		value := fields[field]
		text, isText := value.(string)
		if value == nil || isText && strings.TrimSpace(text) == "" {
			return content.Record{}, invalid(input.Path, fmt.Sprintf("required front-matter field %q is missing or empty", field), 0)
		}
	}
	slug := strings.ToLower(strings.TrimSuffix(filepath.Base(input.Path), filepath.Ext(input.Path)))
	if raw, present := fields["slug"]; present && !p.filenameSlug {
		var isText bool
		slug, isText = raw.(string)
		if !isText {
			return content.Record{}, invalid(input.Path, "slug must be a string", 0)
		}
	}
	if !slugPattern.MatchString(slug) {
		return content.Record{}, invalid(input.Path, fmt.Sprintf("slug %q is not lowercase letters, digits and hyphens starting with a letter or digit", slug), 0)
	}
	var draft bool
	if raw, present := fields[p.draftField]; present {
		var isBool bool
		draft, isBool = raw.(bool)
		if !isBool {
			return content.Record{}, invalid(input.Path, p.draftField+" must be true or false", 0)
		}
	}
	date, err := normalizeDate(fields[p.dateField], input.Path, p.dateField)
	if err != nil {
		return content.Record{}, err
	}
	record := content.Record{Slug: slug, Path: input.Path, FrontMatter: fields, Body: body, Draft: draft, Date: date}
	if title, ok := fields["title"].(string); ok {
		record.Title = &title
	}
	return record, nil
}

func (p *Provider) ReadDirectory(ctx context.Context, directory string, options content.Options) ([]content.Record, error) {
	root, err := os.OpenRoot(directory)
	if err != nil {
		return nil, invalid(directory, "content directory cannot be read: "+err.Error(), 0)
	}
	defer root.Close()
	files := root.FS()
	result := []content.Record{}
	seen := make(map[string]string)
	err = fs.WalkDir(files, ".", func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if entry.IsDir() {
			if path != "." && !p.recursive {
				return fs.SkipDir
			}
			return nil
		}
		if !slices.Contains(p.extensions, strings.ToLower(filepath.Ext(path))) {
			return nil
		}
		full := filepath.Join(directory, filepath.FromSlash(path))
		info, err := fs.Stat(files, path)
		if err != nil {
			return invalid(full, "content file cannot be read: "+err.Error(), 0)
		}
		if !info.Mode().IsRegular() {
			return invalid(full, "content path is not a regular file", 0)
		}
		bytes, err := fs.ReadFile(files, path)
		if err != nil {
			return invalid(full, "content file cannot be read: "+err.Error(), 0)
		}
		record, err := p.Parse(content.Source{Text: strings.ToValidUTF8(string(bytes), "\uFFFD"), Path: full}, options)
		if err != nil {
			return err
		}
		if previous, exists := seen[record.Slug]; exists {
			return invalid(full, fmt.Sprintf("slug %q is already used by %s", record.Slug, previous), 0)
		}
		seen[record.Slug] = full
		if !record.Draft || options.IncludeDrafts {
			result = append(result, record)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	slices.SortFunc(result, func(a, b content.Record) int {
		if date := strings.Compare(b.Date, a.Date); date != 0 {
			return date
		}
		return strings.Compare(a.Slug, b.Slug)
	})
	return result, nil
}
