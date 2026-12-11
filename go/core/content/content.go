// Package content defines file-backed reference and publishing content.
package content

import (
	"context"
	"fmt"
)

const Category = "content"
const ValidationCode = "CONTENT_VALIDATION"

type Record struct {
	Slug        string         `json:"slug"`
	Path        string         `json:"path"`
	FrontMatter map[string]any `json:"frontMatter"`
	Body        string         `json:"body"`
	Draft       bool           `json:"draft"`
	Date        string         `json:"date,omitempty"`
	Title       *string        `json:"title,omitempty"`
}

type Options struct {
	IncludeDrafts  bool
	RequiredFields []string
}

type Source struct{ Text, Path string }

// ValidationError identifies the file and, when known, the invalid source line.
type ValidationError struct {
	Path   string `json:"path"`
	Reason string `json:"reason"`
	Line   int    `json:"line,omitempty"`
}

func (*ValidationError) Code() string { return ValidationCode }

func (e *ValidationError) Error() string {
	if e.Line > 0 {
		return fmt.Sprintf("%s:%d: %s", e.Path, e.Line, e.Reason)
	}
	return e.Path + ": " + e.Reason
}

type Provider interface {
	Name() string
	Parse(Source, Options) (Record, error)
	ReadDirectory(context.Context, string, Options) ([]Record, error)
}
