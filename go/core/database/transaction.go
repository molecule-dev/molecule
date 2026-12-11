package database

import (
	"context"
	"errors"
	"reflect"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

// InteractivePool owns the transaction and rolls it back on error or panic.
type InteractivePool interface {
	Pool
	WithinTransaction(context.Context, func(context.Context, Transaction) error) error
}

// PoolScopedStore uses its pool's transaction when given the callback context.
type PoolScopedStore interface {
	DataStore
	TransactionPool() Pool
}

type scopeKey struct{}

type transactionScope struct {
	registry *bond.Registry
	tx       Transaction
	store    DataStore
	storeErr error
	parent   *transactionScope
}

func currentScope(ctx context.Context, registry *bond.Registry) *transactionScope {
	scope, _ := ctx.Value(scopeKey{}).(*transactionScope)
	for ; scope != nil; scope = scope.parent {
		if scope.registry == registry {
			return scope
		}
	}
	return nil
}

// ActiveTransaction returns the transaction scoped to the current application.
func ActiveTransaction(ctx context.Context, registry *bond.Registry) (Transaction, bool) {
	if scope := currentScope(ctx, registry); scope != nil {
		return scope.tx, true
	}
	return nil, false
}

// WithTransaction routes Core queries and data-store calls through one transaction.
// Nested calls with the same registry join the existing transaction. Callers
// must pass the callback's context to each database operation.
func WithTransaction(ctx context.Context, registry *bond.Registry, run func(context.Context) error) error {
	if run == nil {
		return errors.New("database: a transaction callback is required")
	}
	if currentScope(ctx, registry) != nil {
		return run(ctx)
	}
	pool, err := GetPool(registry)
	if err != nil {
		return err
	}
	interactive, ok := pool.(InteractivePool)
	if !ok || !reflect.ValueOf(pool).Comparable() {
		return ErrTransactions
	}
	store, storeErr := GetStore(ctx, registry)
	if storeErr == nil {
		scoped, ok := store.(PoolScopedStore)
		if !ok || scoped.TransactionPool() != pool {
			store, storeErr = nil, ErrTransactionContext
		}
	}
	parent, _ := ctx.Value(scopeKey{}).(*transactionScope)
	return interactive.WithinTransaction(ctx, func(ctx context.Context, tx Transaction) error {
		scope := &transactionScope{registry: registry, tx: tx, store: store, storeErr: storeErr, parent: parent}
		return run(context.WithValue(ctx, scopeKey{}, scope))
	})
}
