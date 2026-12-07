// Package webcontent defines typed web page reading and HTML extraction.
package webcontent

import (
	"context"
	"errors"
	"net/url"
	"strings"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/wiretext"
)

const (
	Category            = "web-content"
	MaxURLChars         = 2048
	MaxHTMLChars        = 2_000_000
	MaxContentChars     = 500_000
	MaxLinks            = 200
	MaxLinkTextChars    = 200
	MaxWaitMilliseconds = 5000
)

type Format string
type Mode string

const (
	Markdown Format = "markdown"
	Text     Format = "text"
	Raw      Mode   = "raw"
	Browser  Mode   = "browser"
)

var (
	ErrProvider = errors.New("web content: configure a content provider")
	ErrInput    = errors.New("web content: invalid source or options")
	ErrTooLarge = errors.New("web content: supplied HTML exceeds the character limit")
	ErrMode     = errors.New("web content: provider cannot execute page JavaScript")
	ErrHTML     = errors.New("web content: could not read HTML")
)

type Source struct {
	URL     string `json:"url,omitempty"`
	HTML    string `json:"html,omitempty"`
	BaseURL string `json:"baseUrl,omitempty"`
}

type Options struct {
	Mode         Mode   `json:"mode,omitempty"`
	Format       Format `json:"format,omitempty"`
	IncludeLinks *bool  `json:"includeLinks,omitempty"`
	SettleMS     *int   `json:"settleMs,omitempty"`
}

type Link struct {
	URL  string `json:"url"`
	Text string `json:"text"`
}

type Result struct {
	URL         string  `json:"url,omitempty"`
	FinalURL    string  `json:"finalUrl,omitempty"`
	StatusCode  int     `json:"statusCode,omitempty"`
	ContentType string  `json:"contentType,omitempty"`
	Title       string  `json:"title,omitempty"`
	Description string  `json:"description,omitempty"`
	Content     string  `json:"content"`
	Format      Format  `json:"format"`
	Links       *[]Link `json:"links,omitempty"`
	Truncated   bool    `json:"truncated"`
	Bytes       int     `json:"bytes"`
}

type Provider interface {
	Fetch(context.Context, Source, Options) (Result, error)
	Extract(context.Context, Source, Options) (Result, error)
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

func FetchContent(ctx context.Context, registry *bond.Registry, source Source, options Options) (Result, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return Result{}, err
	}
	return provider.Fetch(ctx, source, options)
}

func ExtractContent(ctx context.Context, registry *bond.Registry, source Source, options Options) (Result, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return Result{}, err
	}
	return provider.Extract(ctx, source, options)
}

func Validate(source Source, options Options, fetch bool) (Source, error) {
	source.URL = strings.TrimSpace(source.URL)
	source.BaseURL = strings.TrimSpace(source.BaseURL)
	if fetch && (source.URL == "" || source.HTML != "") || !fetch && (source.URL != "" || source.HTML == "") ||
		source.URL != "" && !validURL(source.URL) || source.BaseURL != "" && !validURL(source.BaseURL) ||
		options.Mode != "" && options.Mode != Raw && options.Mode != Browser ||
		options.Format != "" && options.Format != Markdown && options.Format != Text ||
		options.SettleMS != nil && (*options.SettleMS < 0 || *options.SettleMS > MaxWaitMilliseconds) {
		return Source{}, ErrInput
	}
	if _, tooLarge := wiretext.Prefix(source.HTML, MaxHTMLChars); tooLarge {
		return Source{}, ErrTooLarge
	}
	return source, nil
}

func validURL(raw string) bool {
	if _, tooLong := wiretext.Prefix(raw, MaxURLChars); tooLong {
		return false
	}
	address, err := url.Parse(raw)
	return err == nil && address.Hostname() != "" && address.User == nil && (address.Scheme == "http" || address.Scheme == "https")
}
