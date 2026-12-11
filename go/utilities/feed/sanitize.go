package feed

import (
	"strings"

	"golang.org/x/net/html"
	"golang.org/x/net/html/atom"
)

// SanitizeHTML retains formatting useful in feed readers and drops interactive,
// embedded, scripting, and styling elements. Rendering is performed after parsing
// so encoded attributes and malformed source use the same policy.
func SanitizeHTML(markup string) string {
	if len(markup) > maxFeedSize {
		return ""
	}
	if !strings.Contains(markup, "<") {
		return markup
	}
	root := &html.Node{Type: html.ElementNode, Data: "div", DataAtom: atom.Div}
	nodes, err := html.ParseFragment(strings.NewReader(markup), root)
	if err != nil {
		return ""
	}
	for _, node := range nodes {
		appendSafe(root, node)
	}
	var result strings.Builder
	for child := root.FirstChild; child != nil; child = child.NextSibling {
		if err := html.Render(&result, child); err != nil {
			return ""
		}
	}
	return result.String()
}

func appendSafe(parent, node *html.Node) {
	switch node.Type {
	case html.TextNode:
		parent.AppendChild(&html.Node{Type: html.TextNode, Data: node.Data})
		return
	case html.ElementNode:
		if node.Namespace != "" {
			return
		}
	default:
		return
	}
	switch node.DataAtom {
	case atom.Script, atom.Style, atom.Iframe, atom.Template, atom.Object, atom.Embed, atom.Noembed, atom.Noscript:
		return
	case atom.A, atom.Abbr, atom.B, atom.Blockquote, atom.Br, atom.Caption, atom.Code, atom.Dd, atom.Del,
		atom.Div, atom.Dl, atom.Dt, atom.Em, atom.Figcaption, atom.Figure, atom.H1, atom.H2, atom.H3, atom.H4,
		atom.H5, atom.H6, atom.Hr, atom.I, atom.Img, atom.Kbd, atom.Li, atom.Mark, atom.Ol, atom.P, atom.Pre,
		atom.S, atom.Small, atom.Span, atom.Strong, atom.Sub, atom.Sup, atom.Table, atom.Tbody, atom.Td,
		atom.Th, atom.Thead, atom.Tr, atom.U, atom.Ul:
		clean := &html.Node{Type: html.ElementNode, Data: node.Data, DataAtom: node.DataAtom}
		for _, attr := range node.Attr {
			if attr.Namespace != "" {
				continue
			}
			switch attr.Key {
			case "alt", "title", "lang":
				clean.Attr = append(clean.Attr, attr)
			case "href", "src":
				if node.DataAtom == atom.A && attr.Key == "href" || node.DataAtom == atom.Img && attr.Key == "src" {
					attr.Val = safeURL(attr.Val)
					if attr.Val == "about:blank" {
						attr.Val = "#"
					}
					clean.Attr = append(clean.Attr, attr)
				}
			}
		}
		parent.AppendChild(clean)
		parent = clean
	}
	for child := node.FirstChild; child != nil; child = child.NextSibling {
		appendSafe(parent, child)
	}
}
