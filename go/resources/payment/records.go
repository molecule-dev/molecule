package payment

import (
	"context"
	"errors"
	"regexp"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/payments"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const (
	// ResourceName is the canonical Molecule resource name for payment records.
	ResourceName = "Payment"
	// TableName is the database table storing verified payment records.
	TableName = "payments"
	table     = TableName
)

var customerField = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_]{0,63}$`)
var columns = []string{"id", "userId", "platformKey", "productId", "transactionId", "data", "receipt", "createdAt", "updatedAt"}
var _ payments.RecordService = (*Ledger)(nil)

// RecordConflictError identifies a transaction already claimed by an account.
// The error string omits the transaction ID because some providers use a token.
type RecordConflictError struct {
	PlatformKey   string
	TransactionID string `json:"-"`
	cause         *database.UniqueViolation
}

func (*RecordConflictError) Error() string { return payments.ErrRecordConflict.Error() }

func (*RecordConflictError) Is(target error) bool { return target == payments.ErrRecordConflict }

func (err *RecordConflictError) Unwrap() error {
	if err.cause == nil {
		return nil
	}
	return err.cause
}

type Ledger struct {
	store database.DataStore
	query database.Executor
	clock func() time.Time
}

func NewLedger(store database.DataStore, query database.Executor, clock func() time.Time) (*Ledger, error) {
	if store == nil || query == nil {
		return nil, errors.New("payment: payment records require a database and data store")
	}
	if clock == nil {
		clock = time.Now
	}
	return &Ledger{store: store, query: query, clock: clock}, nil
}

func (l *Ledger) Store(ctx context.Context, record payments.Record) error {
	return l.StoreIn(ctx, l.store, record)
}

// StoreIn records a claim using the caller's transaction data store when a
// payment grant and the transaction's ownership must commit together.
func (l *Ledger) StoreIn(ctx context.Context, store database.DataStore, record payments.Record) error {
	if !uuid.Valid(record.UserID) || !resourcewire.ReferenceSegment(record.Platform) ||
		!resourcewire.ReferenceSegment(record.TransactionID) || !resourcewire.ReferenceSegment(record.ProductID) {
		return errors.New("payment: incomplete verified payment record")
	}
	if record.Data == nil {
		record.Data = map[string]any{}
	}
	data, err := resourcewire.JSONText(record.Data, false)
	if err != nil {
		return err
	}
	now := l.clock().UTC()
	_, err = store.Create(ctx, table, database.Record{"id": uuid.New(), "userId": record.UserID, "platformKey": record.Platform,
		"productId": record.ProductID, "transactionId": record.TransactionID, "data": data, "receipt": record.Receipt,
		"createdAt": now, "updatedAt": now})
	var uniqueness *database.UniqueViolation
	if errors.As(err, &uniqueness) {
		return &RecordConflictError{PlatformKey: record.Platform, TransactionID: record.TransactionID, cause: uniqueness}
	}
	return err
}

func (l *Ledger) FindByTransaction(ctx context.Context, platform, transaction string) (*payments.Record, error) {
	return l.FindByTransactionIn(ctx, l.store, platform, transaction)
}

func (l *Ledger) FindByTransactionIn(ctx context.Context, store database.DataStore, platform, transaction string) (*payments.Record, error) {
	if platform == "" || transaction == "" {
		return nil, nil
	}
	return find(ctx, store, []database.Condition{equal("platformKey", platform), equal("transactionId", transaction)})
}

func (l *Ledger) FindByUser(ctx context.Context, user, platform string) (*payments.Record, error) {
	return l.FindByUserIn(ctx, l.store, user, platform)
}

func (l *Ledger) FindByUserIn(ctx context.Context, store database.DataStore, user, platform string) (*payments.Record, error) {
	if !uuid.Valid(user) || platform == "" {
		return nil, nil
	}
	return find(ctx, store, []database.Condition{equal("userId", user), equal("platformKey", platform)})
}

func find(ctx context.Context, store database.DataStore, where []database.Condition) (*payments.Record, error) {
	limit := 1
	rows, err := store.FindMany(ctx, table, database.FindOptions{Select: columns, AsText: []string{"data"}, Where: where, Limit: &limit,
		Order: []database.Order{{Field: "updatedAt", Descending: true}, {Field: "id"}}})
	if err != nil || len(rows) == 0 {
		return nil, err
	}
	row := rows[0]
	data, err := resourcewire.DecodeJSON[map[string]any](row["data"])
	if err != nil {
		return nil, err
	}
	return &payments.Record{ID: resourcewire.ID(row["id"]), UserID: resourcewire.ID(row["userId"]), Platform: text(row["platformKey"]),
		TransactionID: text(row["transactionId"]), ProductID: text(row["productId"]), Data: data,
		Receipt: resourcewire.OptionalString(row["receipt"]), CreatedAt: resourcewire.Time(row["createdAt"]), UpdatedAt: resourcewire.Time(row["updatedAt"])}, nil
}

func (l *Ledger) FindByCustomerData(ctx context.Context, platform, key, value string) (string, error) {
	if platform == "" || !customerField.MatchString(key) || value == "" {
		return "", nil
	}
	// The SQL JSON text operator is supported in both the PostgreSQL JSONB
	// schema and SQLite's equivalent storage. Bind the key and value separately.
	rows, err := l.query.Query(ctx, `SELECT DISTINCT "userId" FROM "payments"
		WHERE "platformKey" = $1 AND ("data" ->> CAST($2 AS TEXT)) = $3 LIMIT 2`, platform, key, value)
	if err != nil || len(rows.Values) == 0 {
		return "", err
	}
	if len(rows.Values) > 1 {
		return "", payments.ErrRecordConflict
	}
	return resourcewire.ID(rows.Values[0][0]), nil
}

func (l *Ledger) DeleteByUser(ctx context.Context, user string) error {
	if !uuid.Valid(user) {
		return nil
	}
	_, err := l.store.DeleteMany(ctx, table, []database.Condition{equal("userId", user)})
	return err
}

func equal(field, value string) database.Condition {
	return database.Condition{Field: field, Operator: database.Equal, Value: value}
}

func text(value any) string { str, _ := value.(string); return str }
