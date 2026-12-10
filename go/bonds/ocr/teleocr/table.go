package teleocr

import (
	"fmt"
	"io"
	"regexp"
	"strconv"
	"strings"

	nethtml "golang.org/x/net/html"
)

const maxTableCells = 8192

var tableTokens = regexp.MustCompile(strings.Join(OTSLTokens(), "|"))
var cellEscaper = strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", "\"",
	"&quot;", "'", "&#x27;")

// OTSLTokens returns the delimiters recognized by the table formatter.
func OTSLTokens() []string { return []string{"<nl>", "<fcel>", "<ecel>", "<lcel>", "<ucel>", "<xcel>"} }

type cell struct {
	token string
	text  string
}

// TableHTML renders TeleOCR table tokens, preserving spans and escaping cell text.
func TableHTML(input string) string {
	if len(input) > 1<<20 {
		return ""
	}
	if strings.HasPrefix(input, "<table") && strings.HasSuffix(input, "</table>") {
		if safeTable(input) {
			return input
		}
		return ""
	}
	matches := tableTokens.FindAllStringIndex(input, maxTableCells+1)
	if len(matches) == 0 || len(matches) > maxTableCells {
		return ""
	}
	var rows [][]cell
	var row []cell
	for index, match := range matches {
		token := input[match[0]:match[1]]
		if token == "<nl>" {
			if len(row) > 0 {
				rows, row = append(rows, row), nil
			}
			continue
		}
		value := cell{token: token}
		if token == "<fcel>" {
			stop := len(input)
			if index+1 < len(matches) {
				stop = matches[index+1][0]
			}
			value.text = strings.TrimSpace(input[match[1]:stop])
		}
		row = append(row, value)
	}
	if len(row) > 0 {
		rows = append(rows, row)
	}
	var out strings.Builder
	out.WriteString("<table>")
	origins := 0
	for r, line := range rows {
		out.WriteString("<tr>")
		for c, current := range line {
			if current.token != "<fcel>" && current.token != "<ecel>" {
				continue
			}
			origins++
			cols, height := 1, 1
			for i := c + 1; i < len(line); i++ {
				if line[i].token != "<lcel>" && line[i].token != "<xcel>" {
					break
				}
				cols++
			}
			for i := r + 1; i < len(rows) && c < len(rows[i]); i++ {
				if rows[i][c].token != "<ucel>" && rows[i][c].token != "<xcel>" {
					break
				}
				height++
			}
			out.WriteString("<td")
			if height > 1 {
				fmt.Fprintf(&out, " rowspan=\"%d\"", height)
			}
			if cols > 1 {
				fmt.Fprintf(&out, " colspan=\"%d\"", cols)
			}
			out.WriteByte('>')
			out.WriteString(cellEscaper.Replace(current.text))
			out.WriteString("</td>")
		}
		out.WriteString("</tr>")
	}
	if origins == 0 {
		return ""
	}
	out.WriteString("</table>")
	return out.String()
}

func safeTable(input string) bool {
	tokens := nethtml.NewTokenizer(strings.NewReader(input))
	for {
		switch tokens.Next() {
		case nethtml.ErrorToken:
			return tokens.Err() == io.EOF
		case nethtml.TextToken:
			continue
		case nethtml.StartTagToken, nethtml.EndTagToken, nethtml.SelfClosingTagToken:
			tag := tokens.Token()
			switch tag.Data {
			case "table", "caption", "thead", "tbody", "tfoot", "tr", "th", "td":
			default:
				return false
			}
			for _, attr := range tag.Attr {
				if attr.Namespace != "" || attr.Key != "rowspan" && attr.Key != "colspan" || tag.Data != "td" && tag.Data != "th" {
					return false
				}
				n, err := strconv.Atoi(attr.Val)
				if err != nil || n < 1 || n > maxTableCells {
					return false
				}
			}
		default:
			return false
		}
	}
}

// FormatFormula normalizes a TeleOCR formula into delimited LaTeX.
func FormatFormula(value string) string {
	value = strings.TrimSpace(value)
	value = strings.TrimPrefix(value, `\[`)
	value = strings.TrimSuffix(value, `\]`)
	value = strings.TrimSpace(value)
	if strings.HasPrefix(value, "$") && strings.HasSuffix(value, "$") {
		return value
	}
	return "$$" + value + "$$"
}
