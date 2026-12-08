package database

import (
	"context"
	"errors"
	"fmt"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

var (
	ErrPool         = errors.New("database: configure a default connection pool")
	ErrStore        = errors.New("database: configure a default data store")
	ErrTransactions = errors.New("database: the configured pool does not support interactive transactions")
)

func SetPool(registry *bond.Registry, pool Pool) error {
	return bond.Replace(registry, Category, pool)
}

func GetPool(registry *bond.Registry) (Pool, error) {
	pool, err := bond.RequireSingleton[Pool](registry, Category)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrPool, err)
	}
	return pool, nil
}

func HasPool(registry *bond.Registry) bool {
	_, found := bond.GetSingleton[Pool](registry, Category)
	return found
}

func SetStore(registry *bond.Registry, store DataStore) error {
	return bond.Replace(registry, StoreCategory, store)
}

func GetStore(ctx context.Context, registry *bond.Registry) (DataStore, error) {
	if scope := currentScope(ctx, registry); scope != nil {
		return scope.store, scope.storeErr
	}
	store, err := bond.RequireSingleton[DataStore](registry, StoreCategory)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrStore, err)
	}
	return store, nil
}

func HasStore(registry *bond.Registry) bool {
	_, found := bond.GetSingleton[DataStore](registry, StoreCategory)
	return found
}

func Query(ctx context.Context, registry *bond.Registry, statement string, args ...any) (Rows, error) {
	if tx, active := ActiveTransaction(ctx, registry); active {
		return tx.Query(ctx, statement, args...)
	}
	pool, err := GetPool(registry)
	if err != nil {
		return Rows{}, err
	}
	return pool.Query(ctx, statement, args...)
}

func Exec(ctx context.Context, registry *bond.Registry, statement string, args ...any) (int64, error) {
	if tx, active := ActiveTransaction(ctx, registry); active {
		return tx.Exec(ctx, statement, args...)
	}
	pool, err := GetPool(registry)
	if err != nil {
		return 0, err
	}
	return pool.Exec(ctx, statement, args...)
}

func Connect(ctx context.Context, registry *bond.Registry) (Connection, error) {
	if _, active := ActiveTransaction(ctx, registry); active {
		return nil, ErrTransactionContext
	}
	pool, err := GetPool(registry)
	if err != nil {
		return nil, err
	}
	return pool.Connect(ctx)
}

func End(ctx context.Context, registry *bond.Registry) error {
	if _, active := ActiveTransaction(ctx, registry); active {
		return ErrTransactionContext
	}
	pool, err := GetPool(registry)
	if err != nil {
		return err
	}
	return pool.Close()
}
