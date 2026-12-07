// Package address stores private mailing addresses and their per-owner defaults.
package address

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const table = "addresses"

var ErrNotFound = errors.New("address: record not found")

// Address is a saved shipping or billing destination.
type Address struct {
	ID                string  `json:"id"`
	UserID            string  `json:"userId"`
	Label             *string `json:"label"`
	RecipientName     string  `json:"recipientName"`
	Line1             string  `json:"line1"`
	Line2             *string `json:"line2"`
	City              string  `json:"city"`
	Region            *string `json:"region"`
	PostalCode        string  `json:"postalCode"`
	CountryISO        string  `json:"countryIso"`
	Phone             *string `json:"phone"`
	IsDefaultShipping bool    `json:"isDefaultShipping"`
	IsDefaultBilling  bool    `json:"isDefaultBilling"`
	CreatedAt         string  `json:"createdAt"`
	UpdatedAt         string  `json:"updatedAt"`
}

// Service uses a transaction-capable store to preserve each user's defaults.
type Service struct {
	store database.TransactionalDataStore
	clock func() time.Time
}

func New(store database.TransactionalDataStore, clock func() time.Time) *Service {
	if clock == nil {
		clock = time.Now
	}
	return &Service{store: store, clock: clock}
}

func (s *Service) Create(ctx context.Context, userID string, input Input) (Address, error) {
	values, issues := input.values(true)
	if len(issues) != 0 {
		return Address{}, errors.New(strings.Join(issues, ", "))
	}
	now := s.clock().UTC()
	values["id"], values["userId"], values["createdAt"], values["updatedAt"] = uuid.New(), userID, now, now
	var result Address
	err := s.write(ctx, userID, func(ctx context.Context, store database.DataStore) error {
		if err := clearDefaults(ctx, store, userID, "", values); err != nil {
			return err
		}
		mutation, err := store.Create(ctx, table, values)
		if err != nil {
			return err
		}
		result, err = decode(mutation.Data)
		return err
	})
	return result, err
}

func (s *Service) List(ctx context.Context, userID string) ([]Address, error) {
	rows, err := s.store.FindMany(ctx, table, database.FindOptions{Where: owned(userID, ""), Order: []database.Order{
		{Field: Shipping.field(), Descending: true}, {Field: Billing.field(), Descending: true}, {Field: "createdAt", Descending: true}, {Field: "id"},
	}})
	if err != nil {
		return nil, err
	}
	result := make([]Address, 0, len(rows))
	for _, row := range rows {
		item, err := decode(row)
		if err != nil {
			return nil, err
		}
		result = append(result, item)
	}
	return result, nil
}

func (s *Service) Get(ctx context.Context, userID, id string) (Address, error) {
	if id == "" {
		return Address{}, ErrNotFound
	}
	row, err := s.store.FindOne(ctx, table, owned(userID, id))
	if err != nil {
		return Address{}, err
	}
	return decode(row)
}

func (s *Service) Count(ctx context.Context, userID string) (int64, error) {
	return s.store.Count(ctx, table, owned(userID, ""))
}

func (s *Service) Default(ctx context.Context, userID string, kind Kind) (Address, error) {
	field := kind.field()
	if field == "" {
		return Address{}, errors.New("address: invalid default kind")
	}
	row, err := s.store.FindOne(ctx, table, append(owned(userID, ""), match(field, true)))
	if err != nil {
		return Address{}, err
	}
	return decode(row)
}

func (s *Service) Update(ctx context.Context, userID, id string, input Input) (Address, error) {
	values, issues := input.values(false)
	if len(issues) != 0 {
		return Address{}, errors.New(strings.Join(issues, ", "))
	}
	return s.update(ctx, userID, id, values)
}

func (s *Service) SetDefault(ctx context.Context, userID, id string, kind Kind) error {
	field := kind.field()
	if field == "" {
		return errors.New("address: invalid default kind")
	}
	_, err := s.update(ctx, userID, id, database.Record{field: true})
	return err
}

func (s *Service) update(ctx context.Context, userID, id string, values database.Record) (Address, error) {
	if id == "" {
		return Address{}, ErrNotFound
	}
	if len(values) == 0 {
		return s.Get(ctx, userID, id)
	}
	var result Address
	err := s.write(ctx, userID, func(ctx context.Context, store database.DataStore) error {
		row, err := store.FindOne(ctx, table, owned(userID, id))
		if err != nil {
			return err
		}
		if row == nil {
			return ErrNotFound
		}
		if err := clearDefaults(ctx, store, userID, id, values); err != nil {
			return err
		}
		mutation, err := store.UpdateByID(ctx, table, id, values)
		if err != nil {
			return err
		}
		result, err = decode(mutation.Data)
		return err
	})
	return result, err
}

func (s *Service) Delete(ctx context.Context, userID, id string) error {
	if id == "" {
		return ErrNotFound
	}
	return s.write(ctx, userID, func(ctx context.Context, store database.DataStore) error {
		result, err := store.DeleteMany(ctx, table, owned(userID, id))
		if err == nil && result.Affected == 0 {
			return ErrNotFound
		}
		return err
	})
}

func (s *Service) write(ctx context.Context, userID string, change func(context.Context, database.DataStore) error) error {
	if userID == "" {
		return ErrNotFound
	}
	return s.store.WithinTransaction(ctx, func(ctx context.Context, store database.DataStore) error {
		// Acquire the owner row's write lock before reading or clearing any
		// defaults. Reassigning its existing ID leaves profile data untouched.
		lock, err := store.UpdateMany(ctx, "users", []database.Condition{match("id", userID)}, database.Record{"id": userID})
		if err != nil {
			return err
		}
		if lock.Affected != 1 {
			return ErrNotFound
		}
		return change(ctx, store)
	})
}

func clearDefaults(ctx context.Context, store database.DataStore, userID, exceptID string, values database.Record) error {
	for _, kind := range []Kind{Shipping, Billing} {
		field := kind.field()
		if values[field] != true {
			continue
		}
		where := append(owned(userID, ""), match(field, true))
		if exceptID != "" {
			where = append(where, database.Condition{Field: "id", Operator: database.NotEqual, Value: exceptID})
		}
		if _, err := store.UpdateMany(ctx, table, where, database.Record{field: false}); err != nil {
			return err
		}
	}
	return nil
}

func match(field string, value any) database.Condition {
	return database.Condition{Field: field, Operator: database.Equal, Value: value}
}

func owned(userID, id string) []database.Condition {
	where := []database.Condition{match("userId", userID)}
	if id != "" {
		where = append(where, match("id", id))
	}
	return where
}

func decode(row database.Record) (Address, error) {
	if row == nil {
		return Address{}, ErrNotFound
	}
	id, userID := resourcewire.ID(row["id"]), resourcewire.ID(row["userId"])
	if id == "" || userID == "" {
		return Address{}, errors.New("address: database returned invalid identifiers")
	}
	result := Address{ID: id, UserID: userID, CreatedAt: resourcewire.Time(row["createdAt"]), UpdatedAt: resourcewire.Time(row["updatedAt"])}
	result.RecipientName, _ = row["recipientName"].(string)
	result.Line1, _ = row["line1"].(string)
	result.City, _ = row["city"].(string)
	result.PostalCode, _ = row["postalCode"].(string)
	result.CountryISO, _ = row["countryIso"].(string)
	result.Label = optionalString(row["label"])
	result.Line2 = optionalString(row["line2"])
	result.Region = optionalString(row["region"])
	result.Phone = optionalString(row["phone"])
	result.IsDefaultShipping = isTrue(row[Shipping.field()])
	result.IsDefaultBilling = isTrue(row[Billing.field()])
	return result, nil
}

func optionalString(value any) *string {
	if text, ok := value.(string); ok {
		return &text
	}
	return nil
}

func isTrue(value any) bool { return value == true || value == int64(1) }
