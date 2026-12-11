package database

import "context"

// StoreCategory identifies a database-agnostic data store bond.
const StoreCategory = "store"

// Record represents a row keyed by column name.
type Record map[string]any

// Operator is a validated filter operation.
type Operator string

const (
	Equal        Operator = "="
	EqualFold    Operator = "equal_fold"
	NotEqual     Operator = "!="
	Greater      Operator = ">"
	Less         Operator = "<"
	AtLeast      Operator = ">="
	AtMost       Operator = "<="
	In           Operator = "in"
	NotIn        Operator = "not_in"
	Like         Operator = "like"
	ContainsFold Operator = "ilike"
	IsNull       Operator = "is_null"
	IsNotNull    Operator = "is_not_null"
)

// Condition is a field and comparison value. Null operators ignore Value.
type Condition struct {
	Field    string
	Operator Operator
	Value    any
	// Chronological compares date values using the SQL bond's timestamp representation.
	Chronological bool
}

// Order is a validated field and sort direction.
type Order struct {
	Field      string
	Descending bool
	// Chronological orders timestamps by time even when the SQL bond stores text.
	Chronological bool
	// NullsLast keeps missing values after present values in either direction.
	NullsLast bool
	// NullsFirst keeps missing values before present values in either direction.
	NullsFirst bool
}

// FindOptions configures a projection and a paginated, explicitly sorted query.
// Limit is nil when omitted. Offset is valid with or without a limit.
type FindOptions struct {
	Where  []Condition
	Order  []Order
	Select []string
	// AsText renders the named projected columns as SQL text. Use it when
	// a resource needs the stored JSON representation on any SQL engine.
	AsText []string
	Limit  *int
	Offset int
}

// Mutation is a single-row result or an affected count for a bulk operation.
type Mutation struct {
	Data     Record
	Affected int64
}

// DataStore is the database-agnostic CRUD API for resources. Bulk writes
// require at least one valid filter condition.
type DataStore interface {
	FindByID(context.Context, string, any) (Record, error)
	FindOne(context.Context, string, []Condition) (Record, error)
	FindMany(context.Context, string, FindOptions) ([]Record, error)
	Count(context.Context, string, []Condition) (int64, error)
	Create(context.Context, string, Record) (Mutation, error)
	UpdateByID(context.Context, string, any, Record) (Mutation, error)
	UpdateMany(context.Context, string, []Condition, Record) (Mutation, error)
	DeleteByID(context.Context, string, any) (Mutation, error)
	DeleteMany(context.Context, string, []Condition) (Mutation, error)
}

// TransactionalDataStore runs a sequence of resource operations atomically.
// The callback must use the supplied context and store.
type TransactionalDataStore interface {
	DataStore
	WithinTransaction(context.Context, func(context.Context, DataStore) error) error
}

// TransactionKeyLocker is an optional transaction-scoped named lock.
// A false return means that the current database has no compatible named lock.
type TransactionKeyLocker interface {
	LockKey(context.Context, string) (bool, error)
}

// Stores creates a resource data store backed by a database bond.
type Stores interface {
	DataStore() DataStore
}
