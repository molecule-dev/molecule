// Package transaction implements common transaction ownership and SQL guards.
package transaction

import (
	"context"
	"errors"

	"github.com/molecule-dev/molecule/go/bonds/database/internal/sqlcode"
	"github.com/molecule-dev/molecule/go/core/database"
)

type currentPoolKey struct{}

type currentTransaction struct {
	pool   database.Pool
	tx     database.Transaction
	parent *currentTransaction
}

func active(ctx context.Context, pool database.Pool) *currentTransaction {
	current, _ := ctx.Value(currentPoolKey{}).(*currentTransaction)
	for ; current != nil; current = current.parent {
		if poolOwner(current.pool) == poolOwner(pool) {
			return current
		}
	}
	return nil
}

func poolOwner(pool database.Pool) database.Pool {
	if shared, ok := pool.(interface{ TransactionOwner() database.Pool }); ok {
		return shared.TransactionOwner()
	}
	return pool
}

// PoolInContext reports whether ctx belongs to pool's transaction.
func PoolInContext(ctx context.Context, pool database.Pool) bool {
	return active(ctx, pool) != nil
}

// Executor returns the contextual transaction when ctx belongs to this pool.
func Executor(ctx context.Context, pool database.Pool) database.Executor {
	if current := active(ctx, pool); current != nil {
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

	parent, _ := ctx.Value(currentPoolKey{}).(*currentTransaction)
	if err = fn(context.WithValue(ctx, currentPoolKey{}, &currentTransaction{pool: pool, tx: tx, parent: parent}), tx); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// CheckSQL keeps transaction control on the typed transaction API. The first
// executable word of each statement is considered without exposing literals.
func CheckSQL(sql string) error {
	for statement := range sqlcode.Statements(sql) {
		switch sqlcode.FirstWord(statement.Command) {
		case "BEGIN", "START", "COMMIT", "END", "ROLLBACK", "ABORT", "SAVEPOINT", "RELEASE":
			return database.ErrTransactionSQL
		}
	}
	return nil
}
