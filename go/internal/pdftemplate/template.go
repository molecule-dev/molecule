// Package pdftemplate fills PDF markup with escaped application values.
package pdftemplate

import (
	"context"
	"errors"
	"fmt"
	"html"
	"regexp"
	"strings"
)

const MaxHTMLBytes = 2 << 20

var ErrLimit = errors.New("pdf: populated template exceeds the size limit")

func Pattern(open, close string) (*regexp.Regexp, error) {
	if open == "" {
		open = "{{"
	}
	if close == "" {
		close = "}}"
	}
	if len(open) > 32 || len(close) > 32 {
		return nil, errors.New("pdf: invalid template delimiters")
	}
	return regexp.Compile(regexp.QuoteMeta(open) + `\s*(\w+(?:\.\w+)*)\s*` + regexp.QuoteMeta(close))
}

func Fill(ctx context.Context, pattern *regexp.Regexp, template string, values map[string]any) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if len(template) > MaxHTMLBytes {
		return "", ErrLimit
	}
	var output strings.Builder
	end := 0
	for _, match := range pattern.FindAllStringSubmatchIndex(template, -1) {
		key := template[match[2]:match[3]]
		var value any = values
		for part := range strings.SplitSeq(key, ".") {
			fields, _ := value.(map[string]any)
			value = fields[part]
		}
		var replacement string
		if value != nil {
			replacement = html.EscapeString(fmt.Sprint(value))
		}
		if output.Len()+match[0]-end+len(replacement) > MaxHTMLBytes {
			return "", ErrLimit
		}
		output.WriteString(template[end:match[0]])
		output.WriteString(replacement)
		end = match[1]
	}
	if output.Len()+len(template)-end > MaxHTMLBytes {
		return "", ErrLimit
	}
	output.WriteString(template[end:])
	return output.String(), nil
}
