package duckdb

import (
	"fmt"
	"regexp"
	"strings"

	"github.com/molecule-dev/molecule/go/bonds/database/internal/sqlcode"
)

const indexIdentifier = `(?:"[^"]*"|[A-Za-z_][A-Za-z0-9_$-]*)`

var (
	indexHead   = regexp.MustCompile(`(?i)^\s*CREATE\s+(UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?` + indexIdentifier + `\s+ON\s+` + indexIdentifier + `(?:\s*\.\s*` + indexIdentifier + `)*\s*`)
	indexMethod = regexp.MustCompile(`(?i)^USING\s+[A-Za-z_][A-Za-z0-9_]*\s*`)
	indexWhere  = regexp.MustCompile(`(?i)^\s*WHERE\b`)
)

// The mask keeps original byte offsets and leaves quoted names recognizable.
func indexMask(sql string) string {
	var masked strings.Builder
	for span := range sqlcode.Spans(sql) {
		switch {
		case span.Code:
			masked.WriteString(span.Text)
		case len(span.Text) >= 2 && strings.HasPrefix(span.Text, `"`) && strings.HasSuffix(span.Text, `"`):
			masked.WriteByte('"')
			masked.WriteString(strings.Repeat(" ", len(span.Text)-2))
			masked.WriteByte('"')
		default:
			masked.WriteString(strings.Repeat(" ", len(span.Text)))
		}
	}
	return masked.String()
}

func rewriteIndex(sql string) (string, error) {
	masked := indexMask(sql)
	head := indexHead.FindStringSubmatchIndex(masked)
	if len(head) == 0 {
		return sql, nil
	}
	open := head[1]
	if method := indexMethod.FindStringIndex(masked[open:]); method != nil {
		open += method[1]
	}
	if open == len(masked) || masked[open] != '(' {
		return "", fmt.Errorf("%w: index declaration", ErrUnsupported)
	}
	closeAt := indexParenClose(masked, open)
	if closeAt < 0 {
		return "", fmt.Errorf("%w: index column list", ErrUnsupported)
	}
	before := sql[:head[1]] + "("
	columns := sql[open+1 : closeAt]
	after := masked[closeAt+1:]
	where := indexWhere.FindStringIndex(after)
	if where == nil {
		if suffix := strings.TrimSpace(after); suffix != "" && suffix != ";" {
			return "", fmt.Errorf("%w: index options", ErrUnsupported)
		}
		return before + columns + sql[closeAt:], nil
	}
	end := closeAt + 1 + len(after)
	if semicolon := strings.LastIndexByte(after, ';'); semicolon >= 0 {
		end = closeAt + 1 + semicolon
	}
	predicate := strings.TrimSpace(sql[closeAt+1+where[1] : end])
	if predicate == "" {
		return "", fmt.Errorf("%w: empty partial index predicate", ErrUnsupported)
	}
	if head[2] >= 0 {
		for span := range sqlcode.Spans(predicate) {
			if span.Offset+len(span.Text) == len(predicate) && strings.HasPrefix(span.Text, "--") {
				predicate += "\n"
			}
		}
		// NULL keys remain distinct, so rows outside the predicate cannot
		// conflict with rows inside it or with one another.
		parts := splitIndexColumns(columns, masked[open+1:closeAt])
		for i, column := range parts {
			if column == "" {
				return "", fmt.Errorf("%w: empty index column", ErrUnsupported)
			}
			parts[i] = "(CASE WHEN (" + predicate + ") THEN (" + column + ") END)"
		}
		columns = strings.Join(parts, ", ")
	}
	return before + columns + ")" + sql[end:], nil
}

func indexParenClose(masked string, start int) int {
	depth := 0
	for i := start; i < len(masked); i++ {
		switch masked[i] {
		case '(':
			depth++
		case ')':
			depth--
			if depth == 0 {
				return i
			}
		}
	}
	return -1
}

func splitIndexColumns(columns, masked string) []string {
	var parts []string
	start, depth := 0, 0
	for i := range masked {
		switch masked[i] {
		case '(':
			depth++
		case ')':
			depth--
		case ',':
			if depth == 0 {
				parts = append(parts, strings.TrimSpace(columns[start:i]))
				start = i + 1
			}
		}
	}
	return append(parts, strings.TrimSpace(columns[start:]))
}
