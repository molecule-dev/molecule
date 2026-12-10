// Package readability extracts articles without running page scripts.
package readability

import (
	"context"
	"net/url"
	"strings"
	"time"

	readable "codeberg.org/readeck/go-readability/v2"
	"github.com/JohannesKaufmann/html-to-markdown/v2/converter"
	"github.com/JohannesKaufmann/html-to-markdown/v2/plugin/base"
	"github.com/JohannesKaufmann/html-to-markdown/v2/plugin/commonmark"
	"github.com/JohannesKaufmann/html-to-markdown/v2/plugin/strikethrough"
	"github.com/JohannesKaufmann/html-to-markdown/v2/plugin/table"
	"golang.org/x/net/html"

	"github.com/molecule-dev/molecule/go/core/webcontent"
	"github.com/molecule-dev/molecule/go/internal/webfetch"
	"github.com/molecule-dev/molecule/go/internal/wiretext"
)

const (
	DefaultUserAgent     = "molecule-web-content/1.0 (+https://www.molecule.dev)"
	DefaultMaxFetchBytes = 3 << 20
	DefaultMaxRedirects  = 20
)

type Config struct {
	Timeout              time.Duration
	MaxFetchBytes        int64
	UserAgent            string
	AllowPrivateNetworks bool
}

type ExtractOptions struct {
	BaseURL         string
	Format          webcontent.Format
	IncludeLinks    bool
	MaxContentChars *int
}

// ExtractedContent is the standalone article, without HTTP or input metadata.
type ExtractedContent struct {
	Title       string             `json:"title,omitempty"`
	Description string             `json:"description,omitempty"`
	Content     string             `json:"content"`
	Format      webcontent.Format  `json:"format"`
	Links       *[]webcontent.Link `json:"links,omitempty"`
	Truncated   bool               `json:"truncated"`
}

type Provider struct{ wire *webfetch.Client }

var _ webcontent.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	if config.Timeout == 0 {
		config.Timeout = 30 * time.Second
	}
	if config.MaxFetchBytes == 0 {
		config.MaxFetchBytes = DefaultMaxFetchBytes
	}
	if config.UserAgent == "" {
		config.UserAgent = DefaultUserAgent
	}
	redirects := DefaultMaxRedirects
	wire, err := webfetch.New(webfetch.Config{Timeout: config.Timeout, MaxBodyBytes: config.MaxFetchBytes, MaxRedirects: &redirects,
		UserAgent: config.UserAgent, AllowPrivate: config.AllowPrivateNetworks})
	if err != nil {
		return nil, err
	}
	return &Provider{wire}, nil
}

func (*Provider) Name() string { return "readability" }

func (p *Provider) Fetch(ctx context.Context, source webcontent.Source, options webcontent.Options) (webcontent.Result, error) {
	plan, err := webcontent.Validate(source, options, true)
	if err != nil {
		return webcontent.Result{}, err
	}
	if options.Mode == webcontent.Browser || options.SettleMS != nil && *options.SettleMS != 0 {
		return webcontent.Result{}, webcontent.ErrMode
	}
	page, err := p.wire.Get(ctx, plan.URL, webfetch.Request{
		AcceptHeader: "text/html,application/xhtml+xml,text/*;q=0.9,*/*;q=0.1",
		AllowMissing: true, AllowHTTPError: true, Decompress: true, AllRedirectStatuses: true,
	})
	if err != nil {
		return webcontent.Result{}, err
	}
	out, err := extract(ctx, string(page.Body), page.FinalURL, options, webcontent.MaxContentChars)
	if err != nil {
		return webcontent.Result{}, err
	}
	out.URL, out.FinalURL, out.StatusCode, out.ContentType = plan.URL, page.FinalURL, page.Status, page.ContentType
	return out, nil
}

func (p *Provider) Extract(ctx context.Context, source webcontent.Source, options webcontent.Options) (webcontent.Result, error) {
	plan, err := webcontent.Validate(source, options, false)
	if err != nil {
		return webcontent.Result{}, err
	}
	if options.Mode == webcontent.Browser || options.SettleMS != nil && *options.SettleMS != 0 {
		return webcontent.Result{}, webcontent.ErrMode
	}
	return extract(ctx, plan.HTML, plan.BaseURL, options, webcontent.MaxContentChars)
}

// ExtractReadable reads a supplied document without starting a browser or making requests.
func ExtractReadable(ctx context.Context, source string, options ExtractOptions) (ExtractedContent, error) {
	maxChars := webcontent.MaxContentChars
	if options.MaxContentChars != nil {
		maxChars = *options.MaxContentChars
	}
	if maxChars < 0 || maxChars > webcontent.MaxContentChars {
		return ExtractedContent{}, webcontent.ErrInput
	}
	settings := webcontent.Options{Format: options.Format, IncludeLinks: &options.IncludeLinks}
	plan, err := webcontent.Validate(webcontent.Source{HTML: source, BaseURL: options.BaseURL}, settings, false)
	if err != nil {
		return ExtractedContent{}, err
	}
	result, err := extract(ctx, plan.HTML, plan.BaseURL, settings, maxChars)
	if err != nil {
		return ExtractedContent{}, err
	}
	return ExtractedContent{Title: result.Title, Description: result.Description, Content: result.Content,
		Format: result.Format, Links: result.Links, Truncated: result.Truncated}, nil
}

func extract(ctx context.Context, source, resourceURL string, options webcontent.Options, maxChars int) (webcontent.Result, error) {
	if err := ctx.Err(); err != nil {
		return webcontent.Result{}, err
	}
	doc, err := html.ParseWithOptions(strings.NewReader(source), html.ParseOptionEnableScripting(false))
	if err != nil {
		return webcontent.Result{}, webcontent.ErrHTML
	}
	format := options.Format
	if format == "" {
		format = webcontent.Markdown
	}
	result := webcontent.Result{URL: resourceURL, Format: format, Bytes: len(source)}
	result.Title = webfetch.Head(source).Title
	result.Description = description(doc)
	baseURL := effectiveBase(doc, resourceURL)
	if options.IncludeLinks != nil && *options.IncludeLinks {
		list := collectLinks(doc, baseURL)
		result.Links = &list
	}
	var parent *url.URL
	if baseURL != "" {
		parent, _ = url.Parse(baseURL)
	}
	engine := readable.NewParser()
	engine.MaxElemsToParse = 100_000
	article, err := engine.ParseDocument(doc, parent)
	if err != nil || article.Node == nil {
		if body := findBody(doc); body != nil {
			result.Content = plain(body)
		}
	} else {
		if title := strings.TrimSpace(article.Title()); title != "" {
			result.Title = title
		}
		result.Content = plain(article.Node)
		if format == webcontent.Markdown {
			trustedLinks(article.Node, baseURL)
			convert := converter.NewConverter(converter.WithPlugins(base.NewBasePlugin(), commonmark.NewCommonmarkPlugin(
				commonmark.WithEmDelimiter("_"), commonmark.WithBulletListMarker("*"), commonmark.WithHorizontalRule("* * *"),
				commonmark.WithListEndComment(false), commonmark.WithLinkEmptyHrefBehavior("skip")),
				table.NewTablePlugin(table.WithCellPaddingBehavior(table.CellPaddingBehaviorMinimal)),
				strikethrough.NewStrikethroughPlugin(strikethrough.WithDelimiter("~"))))
			convert.Register.RendererFor("table", converter.TagTypeBlock, renderMarkdownTable, converter.PriorityEarly)
			markdown, err := convert.ConvertNode(article.Node)
			if err != nil {
				return webcontent.Result{}, webcontent.ErrHTML
			}
			result.Content = strings.TrimSpace(string(markdown))
		}
	}
	if err := ctx.Err(); err != nil {
		return webcontent.Result{}, err
	}
	result.Content, result.Truncated = wiretext.Prefix(result.Content, maxChars)
	return result, nil
}

func description(root *html.Node) string {
	for node := range root.Descendants() {
		if node.Type != html.ElementNode || node.Data != "meta" ||
			attribute(node, "name") != "description" && attribute(node, "property") != "og:description" {
			continue
		}
		for _, attr := range node.Attr {
			if attr.Namespace == "" && attr.Key == "content" {
				return strings.TrimSpace(attr.Val)
			}
		}
	}
	return ""
}

func collectLinks(root *html.Node, base string) []webcontent.Link {
	out := []webcontent.Link{}
	seen := make(map[string]bool)
	for node := range root.Descendants() {
		if skipped(node) || node.Type != html.ElementNode || node.Data != "a" {
			continue
		}
		target := webfetch.ResolveLink(attribute(node, "href"), base)
		if target == "" || seen[target] {
			continue
		}
		seen[target] = true
		text, _ := wiretext.Prefix(plain(node), webcontent.MaxLinkTextChars)
		out = append(out, webcontent.Link{URL: target, Text: text})
		if len(out) == webcontent.MaxLinks {
			break
		}
	}
	return out
}

func effectiveBase(root *html.Node, fallback string) string {
	for node := range root.Descendants() {
		if node.Type == html.ElementNode && node.Data == "base" {
			if base := webfetch.ResolveLink(attribute(node, "href"), fallback); base != "" {
				return base
			}
			break
		}
	}
	return fallback
}

func attribute(node *html.Node, key string) string {
	for _, attr := range node.Attr {
		if attr.Namespace == "" && attr.Key == key {
			return attr.Val
		}
	}
	return ""
}

func plain(root *html.Node) string {
	var out strings.Builder
	var appendText func(*html.Node)
	appendText = func(node *html.Node) {
		if skipped(node) {
			return
		}
		if node.Type == html.TextNode {
			out.WriteString(node.Data)
			return
		}
		for child := node.FirstChild; child != nil; child = child.NextSibling {
			appendText(child)
		}
	}
	appendText(root)
	return strings.Join(strings.FieldsFunc(strings.TrimSpace(out.String()), func(char rune) bool {
		return strings.ContainsRune(" \t\r\n\f", char)
	}), " ")
}

func skipped(node *html.Node) bool {
	return node.Type == html.ElementNode && (node.Data == "script" || node.Data == "style" || node.Data == "template")
}

func findBody(root *html.Node) *html.Node {
	for child := range root.Descendants() {
		if child.Type == html.ElementNode && child.Data == "body" {
			return child
		}
	}
	return nil
}

func trustedLinks(root *html.Node, base string) {
	for node := range root.Descendants() {
		if node.Type != html.ElementNode {
			continue
		}
		for index := range node.Attr {
			attr := &node.Attr[index]
			if attr.Key == "href" && node.Data == "a" {
				if target, err := url.Parse(attr.Val); err == nil && target.Scheme == "mailto" && target.Opaque != "" {
					continue
				}
			}
			if attr.Key == "href" || attr.Key == "src" {
				attr.Val = webfetch.ResolveLink(attr.Val, base)
			}
		}
	}
}
