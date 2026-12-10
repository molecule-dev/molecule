package readability

import (
	"strings"

	"github.com/JohannesKaufmann/html-to-markdown/v2/converter"
	"golang.org/x/net/html"
)

func renderMarkdownTable(ctx converter.Context, out converter.Writer, table *html.Node) converter.RenderStatus {
	var rows []*html.Node
	for child := table.FirstChild; child != nil; child = child.NextSibling {
		switch child.Data {
		case "tr":
			rows = append(rows, child)
		case "thead", "tbody", "tfoot":
			for row := child.FirstChild; row != nil; row = row.NextSibling {
				if row.Type == html.ElementNode && row.Data == "tr" {
					rows = append(rows, row)
				}
			}
		}
	}
	if len(rows) == 0 {
		return converter.RenderTryNext
	}
	var headers []*html.Node
	for cell := rows[0].FirstChild; cell != nil; cell = cell.NextSibling {
		if cell.Type != html.ElementNode {
			continue
		}
		if cell.Data != "th" && (cell.Data != "td" || rows[0].Parent.Data != "thead") {
			return converter.RenderTryNext
		}
		headers = append(headers, cell)
	}
	if len(headers) == 0 {
		return converter.RenderTryNext
	}

	out.WriteString("\n\n")
	for index, row := range rows {
		out.WriteByte('|')
		for cell := row.FirstChild; cell != nil; cell = cell.NextSibling {
			if cell.Type != html.ElementNode || cell.Data != "th" && cell.Data != "td" {
				continue
			}
			var content strings.Builder
			ctx.RenderChildNodes(ctx, &content, cell)
			out.WriteString(" " + strings.TrimSpace(content.String()) + " |")
		}
		out.WriteByte('\n')
		if index == 0 {
			out.WriteByte('|')
			for _, cell := range headers {
				separator := "---"
				switch strings.ToLower(attribute(cell, "align")) {
				case "left":
					separator = ":--"
				case "center":
					separator = ":-:"
				case "right":
					separator = "--:"
				}
				out.WriteString(" " + separator + " |")
			}
			out.WriteByte('\n')
		}
	}
	out.WriteByte('\n')
	return converter.RenderSuccess
}
