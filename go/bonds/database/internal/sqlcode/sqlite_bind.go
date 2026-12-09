package sqlcode

import (
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"
)

var numbered = regexp.MustCompile(`\$[0-9]+`)

// ErrSQLiteBind indicates that SQLite ordinals do not match the supplied values.
var ErrSQLiteBind = errors.New("sqlite: invalid parameter binding")

// BindSQLiteParameters converts database pool placeholders to SQLite ordinal bindings.
// D1 bindings can ignore arguments for statements with no placeholders.
func BindSQLiteParameters(statement string, args []any, ignoreUnused bool) (string, []any, error) {
	var rewritten strings.Builder
	var bound []any
	maxIndex := 0
	questionMark := false

	for span := range Spans(statement) {
		if !span.Code {
			rewritten.WriteString(span.Text)
			continue
		}
		questionMark = questionMark || strings.ContainsRune(span.Text, '?')
		start := 0
		for _, match := range numbered.FindAllStringIndex(span.Text, -1) {
			begin, end := match[0], match[1]
			offset := span.Offset + begin
			if offset > 0 && IdentifierByte(statement[offset-1]) {
				continue
			}
			index, err := strconv.Atoi(span.Text[begin+1 : end])
			if err != nil || index < 1 || index > len(args) {
				return "", nil, fmt.Errorf("%w: positional placeholder has no supplied value", ErrSQLiteBind)
			}
			maxIndex = max(maxIndex, index)
			bound = append(bound, args[index-1])
			rewritten.WriteString(span.Text[start:begin])
			rewritten.WriteByte('?')
			start = end
		}
		rewritten.WriteString(span.Text[start:])
	}
	if len(bound) == 0 {
		if len(args) > 0 && !questionMark {
			if ignoreUnused {
				return statement, nil, nil
			}
			return "", nil, fmt.Errorf("%w: values supplied with no positional placeholders", ErrSQLiteBind)
		}
		return statement, args, nil
	}
	if questionMark {
		return "", nil, fmt.Errorf("%w: use one placeholder style per statement", ErrSQLiteBind)
	}
	if maxIndex != len(args) {
		return "", nil, fmt.Errorf("%w: statement expects %d values, received %d", ErrSQLiteBind, maxIndex, len(args))
	}
	return rewritten.String(), bound, nil
}
