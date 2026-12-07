package webfetch

import (
	"net/url"
	"strings"

	"golang.org/x/net/html"
)

const maxHeadBytes = 256 << 10

type Metadata struct {
	OpenGraph map[string]string
	Names     map[string]string
	Title     string
	OEmbedURL string
}

func Head(document string) Metadata {
	if len(document) > maxHeadBytes {
		document = document[:maxHeadBytes]
	}
	doc := html.NewTokenizer(strings.NewReader(document))
	doc.SetMaxBuf(maxHeadBytes)
	result := Metadata{OpenGraph: make(map[string]string), Names: make(map[string]string)}
	inTitle := false
	for {
		switch doc.Next() {
		case html.ErrorToken:
			return result
		case html.StartTagToken, html.SelfClosingTagToken:
			token := doc.Token()
			switch token.Data {
			case "body":
				return result
			case "title":
				inTitle = result.Title == ""
			case "meta":
				attrs := attributes(token)
				value := strings.TrimSpace(attrs["content"])
				setFirst(result.OpenGraph, attrs["property"], value)
				setFirst(result.Names, attrs["name"], value)
			case "link":
				attrs := attributes(token)
				if strings.EqualFold(attrs["type"], "application/json+oembed") && result.OEmbedURL == "" {
					result.OEmbedURL = strings.TrimSpace(attrs["href"])
				}
			}
		case html.TextToken:
			if inTitle {
				result.Title = strings.TrimSpace(string(doc.Text()))
			}
		case html.EndTagToken:
			switch doc.Token().Data {
			case "head":
				return result
			case "title":
				inTitle = false
			}
		}
	}
}

func attributes(token html.Token) map[string]string {
	result := make(map[string]string, len(token.Attr))
	for _, item := range token.Attr {
		if item.Namespace == "" {
			setFirst(result, item.Key, item.Val)
		}
	}
	return result
}

func setFirst(values map[string]string, name, value string) {
	name = strings.ToLower(strings.TrimSpace(name))
	if name != "" && value != "" && values[name] == "" {
		values[name] = value
	}
}

// ResolveLink keeps ordinary web URLs and resolves relative references against a valid base.
func ResolveLink(raw, base string) string {
	raw = strings.TrimSpace(raw)
	address, err := url.Parse(raw)
	if err != nil || raw == "" || address.User != nil {
		return ""
	}
	if !address.IsAbs() {
		parent, err := Validate(base, true)
		if err != nil {
			return ""
		}
		address = parent.ResolveReference(address)
	}
	if address.Hostname() == "" || address.Scheme != "https" && address.Scheme != "http" {
		return ""
	}
	return address.String()
}
