// Package documenttext defines a typed PDF text-extraction bond.
package documenttext

import (
	"context"
	"errors"
	"strings"
	"unicode/utf16"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const (
	Category         = "document-text"
	MaxTextChars     = 500_000
	MaxPages         = 500
	MaxPasswordChars = 256
)

var (
	ErrProvider = errors.New("document text: configure a PDF text provider")
	ErrInput    = errors.New("document text: invalid PDF input or options")
	ErrPassword = errors.New("document text: PDF password is required or incorrect")
	ErrPDF      = errors.New("document text: could not read the PDF")
)

type Input struct {
	Data     []byte
	Password *string
}

type Options struct {
	MaxPages     int
	IncludePages *bool
}

type Page struct {
	PageNumber int    `json:"pageNumber"`
	Text       string `json:"text"`
}

type Info struct {
	Title    string `json:"title,omitempty"`
	Author   string `json:"author,omitempty"`
	Subject  string `json:"subject,omitempty"`
	Creator  string `json:"creator,omitempty"`
	Producer string `json:"producer,omitempty"`
}

type Result struct {
	Text         string `json:"text"`
	Pages        []Page `json:"pages"`
	PageCount    int    `json:"pageCount"`
	Truncated    bool   `json:"truncated"`
	PagesOmitted int    `json:"pagesOmitted"`
	Info         *Info  `json:"info,omitempty"`
}

type Provider interface {
	Extract(context.Context, Input, Options) (Result, error)
}

func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

func GetProvider(registry *bond.Registry) (Provider, error) {
	if registry != nil {
		if provider, ok := bond.Get[Provider](registry, Category); ok {
			return provider, nil
		}
	}
	return nil, ErrProvider
}

func HasProvider(registry *bond.Registry) bool {
	_, err := GetProvider(registry)
	return err == nil
}

func ExtractDocumentText(ctx context.Context, registry *bond.Registry, input Input, options Options) (Result, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return Result{}, err
	}
	return provider.Extract(ctx, input, options)
}

func Validate(input Input, options Options) error {
	if len(input.Data) == 0 || options.MaxPages < 0 || options.MaxPages > MaxPages {
		return ErrInput
	}
	if input.Password != nil {
		if trimmed, truncated := Prefix(*input.Password, MaxPasswordChars); trimmed == "" || truncated {
			return ErrInput
		}
	}
	return nil
}

// Prefix applies the shared UTF-16 wire character limit on a rune boundary.
func Prefix(text string, limit int) (prefix string, truncated bool) {
	for index, codepoint := range text {
		limit -= utf16.RuneLen(codepoint)
		if limit < 0 {
			return text[:index], true
		}
	}
	return text, false
}

// DocumentText joins extracted pages and includes the original counts.
func DocumentText(pages []Page, count, maxText int, includePages bool, info *Info) Result {
	var joined strings.Builder
	truncated := false
	remaining := maxText
	for index, page := range pages {
		if index > 0 {
			prefix, more := Prefix("\n\n", remaining)
			joined.WriteString(prefix)
			remaining -= len(prefix)
			if more {
				truncated = true
				break
			}
		}
		prefix, more := Prefix(page.Text, remaining)
		joined.WriteString(prefix)
		if more {
			truncated = true
			break
		}
		for _, codepoint := range prefix {
			remaining -= utf16.RuneLen(codepoint)
		}
	}
	if !includePages || pages == nil {
		pages = []Page{}
	}
	return Result{Text: joined.String(), Pages: pages, PageCount: count, Truncated: truncated, PagesOmitted: count - len(pages), Info: info}
}
