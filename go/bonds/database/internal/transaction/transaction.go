// Package transaction implements common transaction ownership and SQL guards.
package transaction

import (
	"context"
	"errors"
	"strings"

	"github.com/molecule-dev/molecule/go/bonds/database/internal/sqlcode"
	"github.com/molecule-dev/molecule/go/core/database"
)

type currentPoolKey struct{}

type currentTransaction struct {
	pool database.Pool
	tx   database.Transaction
}

// PoolInContext reports whether ctx belongs to pool's transaction.
func PoolInContext(ctx context.Context, pool database.Pool) bool {
	current, _ := ctx.Value(currentPoolKey{}).(currentTransaction)
	return current.pool == pool
}

// Executor returns the contextual transaction when ctx belongs to this pool.
func Executor(ctx context.Context, pool database.Pool) database.Executor {
	current, _ := ctx.Value(currentPoolKey{}).(currentTransaction)
	if current.pool == pool {
		return current.tx
	}
	return pool
}

// Within owns the transaction for the duration of fn. A panic or error rolls
// back. Cleanup uses the bond's Close so canceled requests cannot strand a checkout.
func Within(ctx context.Context, pool database.Pool, fn func(context.Context, database.Transaction) error) (err error) {
	if PoolInContext(ctx, pool) {
		return database.ErrNestedTransaction
	}
	tx, err := pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() {
		if closeErr := tx.Close(); closeErr != nil {
			err = errors.Join(err, closeErr)
		}
	}()

	if err = fn(context.WithValue(ctx, currentPoolKey{}, currentTransaction{pool, tx}), tx); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// CheckSQL keeps transaction control on the typed transaction API. The first
// executable word of each statement is considered without exposing literals.
func CheckSQL(sql string) error {
	atStart := true
	for span := range sqlcode.Spans(sql) {
		if !span.Code {
			continue
		}
		code := span.Text
		for len(code) > 0 {
			part, rest, more := strings.Cut(code, ";")
			if atStart {
				if word := strings.TrimSpace(part); word != "" {
					if i := strings.IndexAny(word, " \r\n\t(/-"); i >= 0 {
						word = word[:i]
					}
					switch strings.ToUpper(word) {
					case "BEGIN", "START", "COMMIT", "END", "ROLLBACK", "ABORT", "SAVEPOINT", "RELEASE":
						return database.ErrTransactionSQL
					}
					atStart = false
				}
			}
			code = rest
			if more {
				atStart = true
			}
		}
	}
	return nil
}
