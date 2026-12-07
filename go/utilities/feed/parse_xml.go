package feed

import (
	"bytes"
	"encoding/xml"
	"errors"
	"io"
	"strings"
)

type xmlNode struct {
	name       xml.Name
	attributes []xml.Attr
	children   []*xmlNode
	text       strings.Builder
	start, end int64
}

func readXML(body []byte) (*xmlNode, error) {
	decoder := xml.NewDecoder(bytes.NewReader(body))
	var root *xmlNode
	var count int
	stack := make([]*xmlNode, 0, 8)
	for {
		offset := decoder.InputOffset()
		token, err := decoder.Token()
		if errors.Is(err, io.EOF) && root != nil && len(stack) == 0 {
			return root, nil
		}
		if err != nil {
			return nil, ErrParse
		}
		switch token := token.(type) {
		case xml.StartElement:
			count++
			if len(stack) >= maxXMLDepth || count > 100_000 {
				return nil, ErrParse
			}
			node := &xmlNode{name: token.Name, attributes: token.Attr, start: decoder.InputOffset()}
			if len(stack) > 0 {
				parent := stack[len(stack)-1]
				parent.children = append(parent.children, node)
			} else if root == nil {
				root = node
			} else {
				return nil, ErrParse
			}
			stack = append(stack, node)
		case xml.EndElement:
			stack[len(stack)-1].end = offset
			stack = stack[:len(stack)-1]
		case xml.CharData:
			if len(stack) > 0 {
				stack[len(stack)-1].text.Write(token)
			} else if len(bytes.TrimSpace(token)) != 0 {
				return nil, ErrParse
			}
		case xml.Directive:
			return nil, ErrParse
		}
	}
}

func xmlKey(name xml.Name) string {
	switch name.Space {
	case "", atomNS, "http://purl.org/rss/1.0/":
		return name.Local
	case "http://purl.org/dc/elements/1.1/", "dc":
		return "dc:" + name.Local
	case "http://purl.org/rss/1.0/modules/content/", "content":
		return "content:" + name.Local
	case itunesNS, "https://www.itunes.com/dtds/podcast-1.0.dtd", "itunes":
		return "itunes:" + name.Local
	case "http://www.w3.org/1999/xhtml", "xhtml":
		return "xhtml:" + name.Local
	case "http://www.w3.org/XML/1998/namespace", "xml":
		return "xml:" + name.Local
	default:
		return name.Space + ":" + name.Local
	}
}

func (n *xmlNode) child(key string) *xmlNode {
	if n != nil {
		for _, c := range n.children {
			if xmlKey(c.name) == key {
				return c
			}
		}
	}
	return nil
}

func (n *xmlNode) elements(key string) []*xmlNode {
	var result []*xmlNode
	if n != nil {
		for _, c := range n.children {
			if xmlKey(c.name) == key {
				result = append(result, c)
			}
		}
	}
	return result
}

func (n *xmlNode) plain() string {
	if n == nil {
		return ""
	}
	return strings.TrimSpace(n.text.String())
}

func (n *xmlNode) get(keys ...string) string {
	for _, key := range keys {
		for _, child := range n.elements(key) {
			if value := child.plain(); value != "" {
				return value
			}
		}
	}
	return ""
}

func (n *xmlNode) attr(key string) string {
	if n != nil {
		for _, attr := range n.attributes {
			if xmlKey(attr.Name) == key {
				return strings.TrimSpace(attr.Value)
			}
		}
	}
	return ""
}

func (n *xmlNode) content(body []byte, keys ...string) string {
	for _, key := range keys {
		child := n.child(key)
		if child == nil {
			continue
		}
		if len(child.children) > 0 && child.end >= child.start {
			return strings.TrimSpace(string(body[child.start:child.end]))
		}
		if text := child.plain(); text != "" {
			return text
		}
	}
	return ""
}

func readRSS(root *xmlNode, body []byte, format Format, preserve bool) ParsedFeed {
	channel := root.child("channel")
	feed := Metadata{Title: channel.get("title"), Description: channel.get("description"),
		Link: safeURL(channel.get("link")), Language: channel.get("language"), Copyright: channel.get("copyright"), Format: format}
	items := channel.elements("item")
	if format == RDF1 {
		feed.Author = channel.get("dc:creator", "managingEditor")
		feed.Language = channel.get("dc:language", "language")
		feed.UpdatedAt = normalizeDate(channel.get("dc:date", "lastBuildDate"))
		feed.Copyright = channel.get("dc:rights", "copyright")
		items = root.elements("item")
	} else {
		feed.Author = channel.get("managingEditor", "itunes:author")
		feed.UpdatedAt = choose(normalizeDate(channel.get("lastBuildDate")), normalizeDate(channel.get("pubDate")))
		feed.ImageURL = safeURL(choose(channel.child("image").get("url"), channel.child("itunes:image").attr("href")))
		feed.FeedURL = safeURL(choose(selectLink(channel, "self"), channel.child("atom:link").attr("href"), channel.child("atom10:link").attr("href")))
	}
	out := ParsedFeed{Feed: feed, Items: make([]ParsedItem, 0, len(items))}
	for _, node := range items {
		item := ParsedItem{Title: node.get("title"), Link: safeURL(node.get("link")), Summary: contentHTML(node.content(body, "description"), preserve)}
		if format == RDF1 {
			item.Author = node.get("dc:creator")
			item.PublishedAt = normalizeDate(node.get("dc:date", "pubDate"))
			item.Content = contentHTML(node.content(body, "content:encoded"), preserve)
			item.ID = choose(item.Link, itemID(item.Title, item.PublishedAt))
			for _, category := range node.elements("dc:subject") {
				if text := category.plain(); text != "" {
					item.Categories = append(item.Categories, text)
				}
			}
		} else {
			item.Author = node.get("author", "dc:creator", "itunes:author")
			item.PublishedAt = normalizeDate(node.get("pubDate"))
			item.UpdatedAt = normalizeDate(node.get("atom:updated", "dc:date", "updated"))
			item.Content = contentHTML(node.content(body, "content:encoded", "content", "xhtml:body"), preserve)
			item.ID = choose(node.get("guid"), item.Link, itemID(item.Title, item.PublishedAt))
		}
		for _, category := range node.elements("category") {
			if text := category.plain(); text != "" {
				item.Categories = append(item.Categories, text)
			}
		}
		if format == RSS2 {
			completeRSSItem(node, &item)
		}
		out.Items = append(out.Items, item)
	}
	return out
}

func completeRSSItem(node *xmlNode, item *ParsedItem) {
	for _, category := range node.elements("itunes:category") {
		if text := category.attr("text"); text != "" {
			item.Categories = append(item.Categories, text)
		}
	}
	duration := podcastDuration(node.get("itunes:duration"))
	for _, enclosure := range node.elements("enclosure") {
		if addr := enclosure.attr("url"); addr != "" {
			item.Enclosures = append(item.Enclosures, ParsedEnclosure{URL: safeURL(addr), Type: enclosure.attr("type"),
				Length: nonnegative(enclosure.attr("length")), DurationSeconds: duration})
		}
	}
}

func readAtom(root *xmlNode, body []byte, preserve bool) ParsedFeed {
	out := ParsedFeed{Feed: Metadata{
		Title: root.get("title"), Description: root.get("subtitle", "summary"), Link: safeURL(selectLink(root, "alternate")),
		FeedURL: safeURL(selectLink(root, "self")), Language: choose(root.attr("xml:lang"), root.get("language")), UpdatedAt: normalizeDate(root.get("updated")),
		Author: atomName(root), Copyright: root.get("rights"), ImageURL: safeURL(root.get("logo", "icon")), Format: Atom1,
	}, Items: []ParsedItem{}}
	for _, node := range root.elements("entry") {
		item := ParsedItem{Title: node.get("title"), Link: safeURL(selectLink(node, "alternate")),
			Summary: contentHTML(node.content(body, "summary"), preserve), Content: contentHTML(node.content(body, "content"), preserve),
			Author: atomName(node), PublishedAt: normalizeDate(node.get("published", "issued")), UpdatedAt: normalizeDate(node.get("updated", "modified"))}
		item.ID = choose(node.get("id"), item.Link, itemID(item.Title, item.PublishedAt))
		for _, category := range node.elements("category") {
			if text := choose(category.attr("term"), category.attr("label"), category.plain()); text != "" {
				item.Categories = append(item.Categories, text)
			}
		}
		for _, link := range node.elements("link") {
			if addr := link.attr("href"); link.attr("rel") == "enclosure" && addr != "" {
				item.Enclosures = append(item.Enclosures, ParsedEnclosure{URL: safeURL(addr), Type: link.attr("type"),
					Length: nonnegative(link.attr("length")), Title: link.attr("title")})
			}
		}
		out.Items = append(out.Items, item)
	}
	return out
}

func selectLink(node *xmlNode, relation string) string {
	for _, link := range node.elements("link") {
		if choose(link.attr("rel"), "alternate") != relation {
			continue
		}
		href := link.attr("href")
		if href == "" && relation == "alternate" {
			href = link.plain()
		}
		if href != "" {
			return href
		}
	}
	return ""
}

func atomName(node *xmlNode) string {
	author := node.child("author")
	return choose(author.get("name", "email"), author.plain())
}
