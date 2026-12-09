package sqlite

import (
	"errors"

	"github.com/molecule-dev/molecule/go/bonds/database/internal/sqlcode"
)

// ErrBind indicates that a statement's parameters do not match its values.
var ErrBind = sqlcode.ErrSQLiteBind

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
	return sqlcode.BindSQLiteParameters(statement, args, ignoreUnused)
}
