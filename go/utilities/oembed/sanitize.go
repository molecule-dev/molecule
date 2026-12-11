package oembed

import (
	"bytes"
	"strconv"
	"strings"

	"github.com/molecule-dev/molecule/go/internal/webfetch"
	"golang.org/x/net/html"
	"golang.org/x/net/html/atom"
)

// Sanitize returns only the markup and attributes used to render ordinary embeds.
func Sanitize(markup string) string {
	if len(markup) > 1<<20 {
		return ""
	}
	parent := &html.Node{Type: html.ElementNode, Data: "div", DataAtom: atom.Div}
	nodes, err := html.ParseFragment(strings.NewReader(markup), parent)
	if err != nil {
		return ""
	}
	var out bytes.Buffer
	for _, node := range nodes {
		clean := sanitizeNode(node, 0)
		if clean != nil {
			_ = html.Render(&out, clean)
		}
	}
	return out.String()
}

func sanitizeNode(node *html.Node, depth int) *html.Node {
	if depth > 80 {
		return nil
	}
	if node.Type == html.TextNode {
		return &html.Node{Type: html.TextNode, Data: node.Data}
	}
	if node.Type != html.ElementNode || node.Namespace != "" || !allowedTag(node.Data) {
		return nil
	}
	out := &html.Node{Type: node.Type, Data: node.Data, DataAtom: node.DataAtom}
	for _, attr := range node.Attr {
		if attr.Namespace == "" && allowedAttribute(node.Data, attr.Key, attr.Val) {
			out.Attr = append(out.Attr, attr)
		}
	}
	if node.Data == "iframe" {
		if !sourceAttribute(out.Attr) {
			return nil
		}
		out.Attr = append(out.Attr, html.Attribute{Key: "sandbox", Val: "allow-scripts allow-presentation"},
			html.Attribute{Key: "referrerpolicy", Val: "no-referrer"}, html.Attribute{Key: "loading", Val: "lazy"})
		return out
	}
	for child := node.FirstChild; child != nil; child = child.NextSibling {
		if clean := sanitizeNode(child, depth+1); clean != nil {
			out.AppendChild(clean)
		}
	}
	return out
}

func allowedTag(tag string) bool {
	switch tag {
	case "iframe", "a", "img", "picture", "div", "span", "blockquote", "p", "strong", "em",
		"br", "hr", "figure", "figcaption", "cite", "time", "ul", "ol", "li", "pre", "code", "small",
		"table", "thead", "tbody", "tfoot", "tr", "td", "th", "caption":
		return true
	default:
		return false
	}
}

func allowedAttribute(tag, key, value string) bool {
	switch key {
	case "src":
		if tag != "iframe" && tag != "img" {
			return false
		}
		link, err := webfetch.Validate(strings.TrimSpace(value), false)
		return err == nil && (tag != "iframe" || link.Scheme == "https")
	case "href", "cite":
		if key == "href" && tag != "a" || key == "cite" && tag != "blockquote" {
			return false
		}
		_, err := webfetch.Validate(strings.TrimSpace(value), false)
		return err == nil
	case "width", "height", "rowspan", "colspan":
		n, err := strconv.ParseUint(value, 10, 32)
		return err == nil && n > 0 && n <= 8192
	case "title", "alt", "class", "role", "aria-label", "datetime":
		return len(value) <= 1024
	case "allowfullscreen":
		return tag == "iframe"
	default:
		return false
	}
}

func sourceAttribute(attrs []html.Attribute) bool {
	for _, attr := range attrs {
		if attr.Key == "src" {
			return true
		}
	}
	return false
}
