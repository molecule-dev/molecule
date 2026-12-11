package sqlcode

import (
	"iter"
	"regexp"
	"strings"
	"unicode"
)

var triggerBody = regexp.MustCompile(`(?is)^CREATE\s+(?:(?:TEMP|TEMPORARY)\s+)?TRIGGER\b.*\bBEGIN\b`)

// Statement identifies one SQL command without treating protected semicolons
// or a SQLite trigger body as a new top-level command.
type Statement struct {
	Offset, End int
	CodeOffset  int
	Command     string
}

func Statements(text string) iter.Seq[Statement] {
	return func(yield func(Statement) bool) {
		visible := []byte(text)
		for span := range Spans(text) {
			if !span.Code {
				for i := span.Offset; i < span.Offset+len(span.Text); i++ {
					visible[i] = ' '
				}
			}
		}
		statements := string(visible)
		offset, start := 0, 0
		inTrigger := false
		for start < len(statements) {
			part, _, hasSeparator := strings.Cut(statements[start:], ";")
			end := start + len(part)
			if hasSeparator {
				end++
			}
			command := strings.TrimSpace(part)
			switch {
			case inTrigger && !strings.EqualFold(command, "END"):
				start = end
				continue
			case inTrigger:
				inTrigger = false
			case triggerBody.MatchString(command):
				inTrigger = true
				start = end
				continue
			}
			if command != "" && !yield(commandSpan(statements, offset, start+len(part), end)) {
				return
			}
			offset, start = end, end
		}
		if inTrigger {
			yield(commandSpan(statements, offset, len(statements), len(statements)))
		}
	}
}

func commandSpan(sql string, offset, endCode, end int) Statement {
	code := strings.TrimLeftFunc(sql[offset:endCode], unicode.IsSpace)
	return Statement{Offset: offset, End: end, CodeOffset: endCode - len(code), Command: strings.TrimRightFunc(code, unicode.IsSpace)}
}

func FirstWord(command string) string {
	if end := strings.IndexAny(command, " \r\n\t\v\f(/-"); end >= 0 {
		command = command[:end]
	}
	return strings.ToUpper(command)
}
