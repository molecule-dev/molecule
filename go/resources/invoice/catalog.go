package invoice

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const table = "invoices"
const sequence = "invoice_sequences"

var projection = []string{"id", "user_id", "client_id", "number", "status", "items", "subtotal", "tax_rate", "tax_amount", "total", "amount_paid",
	"currency", "issue_date", "due_date", "paid_at", "notes", "created_at", "updated_at"}
var textual = []string{"subtotal", "tax_rate", "tax_amount", "total", "amount_paid", "issue_date", "due_date"}
var order = []database.Order{{Field: "issue_date", Descending: true}, {Field: "created_at", Descending: true, Chronological: true}, {Field: "id"}}

type Service struct {
	store database.TransactionalDataStore
	clock func() time.Time
}

func New(store database.TransactionalDataStore, clock func() time.Time) (*Service, error) {
	if store == nil {
		return nil, errors.New("invoice: transactional store required")
	}
	if clock == nil {
		clock = time.Now
	}
	return &Service{store, clock}, nil
}

func eq(field string, value any) database.Condition {
	return database.Condition{Field: field, Operator: database.Equal, Value: value}
}

func text(row database.Record, field string) string {
	value, _ := row[field].(string)
	return value
}

func fromRow(row database.Record) (Invoice, error) {
	items, err := resourcewire.DecodeJSON[[]LineItem](row["items"])
	if err != nil {
		return Invoice{}, err
	}
	if items == nil {
		items = []LineItem{}
	}
	value := Invoice{ID: resourcewire.ID(row["id"]), UserID: resourcewire.ID(row["user_id"]), ClientID: text(row, "client_id"),
		Number: text(row, "number"), Status: Status(text(row, "status")), Items: items, Currency: text(row, "currency"), IssueDate: text(row, "issue_date"),
		DueDate: resourcewire.OptionalString(row["due_date"]), PaidAt: resourcewire.OptionalTime(row["paid_at"]), Notes: resourcewire.OptionalString(row["notes"]),
		CreatedAt: resourcewire.Time(row["created_at"]), UpdatedAt: resourcewire.Time(row["updated_at"])}
	for _, pair := range []struct {
		column string
		result *float64
	}{
		{"subtotal", &value.Subtotal}, {"tax_amount", &value.TaxAmount}, {"total", &value.Total}, {"tax_rate", &value.TaxRate}, {"amount_paid", &value.AmountPaid},
	} {
		parsed, err := strconv.ParseFloat(text(row, pair.column), 64)
		if err != nil || !nonnegative(parsed) || parsed > maxAmount {
			return Invoice{}, errors.New("invoice: invalid stored amount")
		}
		*pair.result = parsed
	}
	return value, nil
}

func get(ctx context.Context, store database.DataStore, userID, id string) (Invoice, error) {
	if !uuid.Valid(userID) || !uuid.Valid(id) {
		return Invoice{}, ErrNotFound
	}
	limit := 1
	rows, err := store.FindMany(ctx, table, database.FindOptions{Where: []database.Condition{eq("user_id", userID), eq("id", id)},
		Select: projection, AsText: textual, Limit: &limit})
	if err != nil {
		return Invoice{}, err
	}
	if len(rows) == 0 {
		return Invoice{}, ErrNotFound
	}
	return fromRow(rows[0])
}

func (s *Service) Get(ctx context.Context, userID, id string) (Invoice, error) {
	return get(ctx, s.store, userID, id)
}

func (s *Service) List(ctx context.Context, userID string, query Query) (Page, error) {
	if !uuid.Valid(userID) {
		return Page{}, ErrNotFound
	}
	page, limit := max(1, query.Page), query.Limit
	if limit == 0 {
		limit = 50
	}
	limit = min(500, max(1, limit))
	result := Page{Data: []Invoice{}, Page: page, Limit: limit}
	where := []database.Condition{eq("user_id", userID)}
	if query.ClientID != "" {
		where = append(where, eq("client_id", query.ClientID))
	}
	if query.Status != "" {
		if !query.Status.valid() {
			return result, nil
		}
		where = append(where, eq("status", query.Status))
	}
	total, err := s.store.Count(ctx, table, where)
	if err != nil {
		return Page{}, err
	}
	result.Total = total
	if total == 0 || page-1 > (total-1)/limit || page-1 > int64(math.MaxInt)/limit {
		return result, nil
	}
	size := int(limit)
	rows, err := s.store.FindMany(ctx, table, database.FindOptions{Where: where, Select: projection, AsText: textual,
		Order: order, Limit: &size, Offset: int((page - 1) * limit)})
	if err != nil {
		return Page{}, err
	}
	for _, row := range rows {
		value, err := fromRow(row)
		if err != nil {
			return Page{}, err
		}
		result.Data = append(result.Data, value)
	}
	return result, nil
}

func nextNumber(ctx context.Context, tx database.DataStore, userID string, year int) (string, error) {
	stored, err := tx.FindOne(ctx, sequence, []database.Condition{eq("id", userID)})
	if err != nil {
		return "", err
	}
	var count int64
	if stored != nil {
		count, _ = stored["last_number"].(int64)
		if count < 1 {
			return "", errors.New("invoice: invalid sequence")
		}
	} else {
		legacy, err := tx.FindMany(ctx, table, database.FindOptions{Where: []database.Condition{eq("user_id", userID)}, Select: []string{"number"}})
		if err != nil {
			return "", err
		}
		count = int64(len(legacy))
		for _, row := range legacy {
			parts := strings.Split(text(row, "number"), "-")
			if len(parts) == 3 && parts[0] == "INV" {
				number, err := strconv.ParseInt(parts[2], 10, 64)
				if err == nil {
					count = max(count, number)
				}
			}
		}
	}
	var number string
	for count < math.MaxInt64 {
		count++
		candidate := fmt.Sprintf("INV-%d-%04d", year, count)
		occupied, err := tx.Count(ctx, table, []database.Condition{eq("user_id", userID), eq("number", candidate)})
		if err != nil {
			return "", err
		}
		if occupied == 0 {
			number = candidate
			break
		}
	}
	if number == "" {
		return "", errors.New("invoice: numbering exhausted")
	}
	if stored == nil {
		_, err = tx.Create(ctx, sequence, database.Record{"id": userID, "last_number": count})
	} else {
		_, err = tx.UpdateByID(ctx, sequence, userID, database.Record{"last_number": count})
	}
	return number, err
}

func (s *Service) Create(ctx context.Context, userID string, input CreateInput) (Invoice, error) {
	if !uuid.Valid(userID) {
		return Invoice{}, ErrNotFound
	}
	if input.ClientID == "" || len(utf16.Encode([]rune(input.ClientID))) > 255 || strings.ContainsRune(input.ClientID, 0) {
		return Invoice{}, &InvalidInput{"client_id", "invalid_format", "Expected a nonempty client identifier"}
	}
	if len(input.Items) == 0 {
		return Invoice{}, &InvalidInput{"items", "too_small", "Expected at least one line item"}
	}
	if err := validateOptions(input.Notes, input.Currency); err != nil {
		return Invoice{}, err
	}
	var tax float64
	if input.TaxRate != nil {
		tax = *input.TaxRate
	}
	totals, err := ComputeTotals(input.Items, tax)
	if err != nil {
		return Invoice{}, err
	}
	due, err := dueDate(input.DueDate)
	if err != nil {
		return Invoice{}, err
	}
	currency := "USD"
	if input.Currency != nil {
		currency = *input.Currency
	}
	items, err := json.Marshal(input.Items)
	if err != nil {
		return Invoice{}, err
	}
	id, now := uuid.New(), s.clock().UTC()
	var result Invoice
	err = s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		if locker, ok := tx.(database.TransactionKeyLocker); ok {
			if _, err := locker.LockKey(ctx, "invoice:number:"+userID); err != nil {
				return err
			}
		}
		locked, err := resourcewire.LockOwner(ctx, tx, userID)
		if err != nil {
			return err
		}
		if !locked {
			return ErrNotFound
		}
		number, err := nextNumber(ctx, tx, userID, now.Year())
		if err != nil {
			return err
		}
		_, err = tx.Create(ctx, table, database.Record{"id": id, "user_id": userID, "client_id": input.ClientID, "number": number,
			"status": Draft, "items": string(items), "subtotal": totals.Subtotal, "tax_rate": round(tax), "tax_amount": totals.TaxAmount,
			"total": totals.Total, "amount_paid": 0, "currency": currency, "issue_date": now.Format(time.DateOnly), "due_date": due,
			"notes": input.Notes, "created_at": now, "updated_at": now})
		if err != nil {
			return err
		}
		result, err = get(ctx, tx, userID, id)
		return err
	})
	return result, err
}
