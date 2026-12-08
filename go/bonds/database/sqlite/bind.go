package sqlite

import (
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"

	"github.com/molecule-dev/molecule/go/bonds/database/internal/sqlcode"
)

var numbered = regexp.MustCompile(`\$[0-9]+`)

// ErrBind indicates that a statement's parameters do not match its values.
var ErrBind = errors.New("sqlite: invalid parameter binding")

func bind(statement string, args []any) (string, []any, error) {
	statement, bound, err := BindParameters(statement, args, false)
	if err != nil {
		return "", nil, err
	}
	if len(bound) == 0 {
		return statement, bound, nil
	}
	values := make([]any, len(bound))
	for i, value := range bound {
		values[i], err = CoerceParam(value)
		if err != nil {
			return "", nil, errors.Join(ErrBind, err)
		}
	}
	return statement, values, nil
}

// BindParameters converts database pool placeholders to SQLite ordinal bindings.
// D1 bindings can ignore arguments for statements with no placeholders.
func BindParameters(statement string, args []any, ignoreUnused bool) (string, []any, error) {
	var rewritten strings.Builder
	var bound []any
	maxIndex := 0
	questionMark := false

	for span := range sqlcode.Spans(statement) {
		if !span.Code {
			rewritten.WriteString(span.Text)
			continue
		}
		questionMark = questionMark || strings.ContainsRune(span.Text, '?')
		start := 0
		for _, match := range numbered.FindAllStringIndex(span.Text, -1) {
			begin, end := match[0], match[1]
			offset := span.Offset + begin
			if offset > 0 && sqlcode.IdentifierByte(statement[offset-1]) {
				continue
			}
			index, err := strconv.Atoi(span.Text[begin+1 : end])
			if err != nil || index < 1 || index > len(args) {
				return "", nil, fmt.Errorf("%w: positional placeholder has no supplied value", ErrBind)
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
			return "", nil, fmt.Errorf("%w: values supplied with no positional placeholders", ErrBind)
		}
		return statement, args, nil
	}
	if questionMark {
		return "", nil, fmt.Errorf("%w: use one placeholder style per statement", ErrBind)
	}
	if maxIndex != len(args) {
		return "", nil, fmt.Errorf("%w: statement expects %d values, received %d", ErrBind, maxIndex, len(args))
	}
	return rewritten.String(), bound, nil
}
