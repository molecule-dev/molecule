package medication

import (
	"context"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const medications = "medications"
const logs = "medication_logs"

type Service struct {
	store database.TransactionalDataStore
	pool  database.Executor
	clock func() time.Time
}

func New(store database.TransactionalDataStore, pool database.Executor, clock func() time.Time) (*Service, error) {
	if store == nil || pool == nil {
		return nil, &InputError{Field: "database"}
	}
	if clock == nil {
		clock = time.Now
	}
	return &Service{store, pool, clock}, nil
}

func eq(field string, value any) database.Condition {
	return database.Condition{Field: field, Operator: database.Equal, Value: value}
}

func text(row database.Record, field string) string {
	value, _ := row[field].(string)
	return value
}

func date(value any) *string {
	switch value := value.(type) {
	case time.Time:
		result := value.UTC().Format(time.DateOnly)
		return &result
	case string:
		if parsed, err := timestamp(value, "date"); err == nil {
			result := parsed.Format(time.DateOnly)
			return &result
		}
	}
	return nil
}

func fromRow(row database.Record) Medication {
	times, _ := resourcewire.DecodeJSON[[]string](row["times_of_day"])
	if times == nil {
		times = []string{}
	}
	return Medication{ID: resourcewire.ID(row["id"]), OwnerID: resourcewire.ID(row["owner_id"]), Name: text(row, "name"),
		GenericName: resourcewire.OptionalString(row["generic_name"]), Dosage: text(row, "dosage"), Unit: resourcewire.OptionalString(row["unit"]),
		Frequency: Frequency(text(row, "frequency")), TimesOfDay: times, StartDate: date(row["start_date"]), EndDate: date(row["end_date"]),
		Notes: resourcewire.OptionalString(row["notes"]), IsActive: resourcewire.Bool(row["is_active"]),
		CreatedAt: resourcewire.Time(row["created_at"]), UpdatedAt: resourcewire.Time(row["updated_at"])}
}

func ownedScope(owner, id string) []database.Condition {
	return []database.Condition{eq("id", id), eq("owner_id", owner)}
}

func read(ctx context.Context, store database.DataStore, owner, id string) (Medication, error) {
	if !uuid.Valid(owner) || !uuid.Valid(id) {
		return Medication{}, ErrNotFound
	}
	row, err := store.FindOne(ctx, medications, ownedScope(owner, id))
	if err == nil && row == nil {
		err = ErrNotFound
	}
	return fromRow(row), err
}

func (s *Service) Read(ctx context.Context, owner, id string) (Medication, error) {
	return read(ctx, s.store, owner, id)
}

func (s *Service) List(ctx context.Context, owner string, includeInactive bool) ([]Medication, error) {
	if !uuid.Valid(owner) {
		return nil, ErrOwner
	}
	where := []database.Condition{eq("owner_id", owner)}
	if !includeInactive {
		where = append(where, eq("is_active", true))
	}
	rows, err := s.store.FindMany(ctx, medications, database.FindOptions{Where: where,
		Order: []database.Order{{Field: "name"}, {Field: "id"}}})
	if err != nil {
		return nil, err
	}
	result := make([]Medication, 0, len(rows))
	for _, row := range rows {
		result = append(result, fromRow(row))
	}
	return result, nil
}

func (s *Service) Create(ctx context.Context, owner string, input Input) (Medication, error) {
	if !uuid.Valid(owner) {
		return Medication{}, ErrOwner
	}
	values, err := input.record(true, Medication{})
	if err != nil {
		return Medication{}, err
	}
	now := s.clock().UTC()
	values["id"], values["owner_id"], values["created_at"], values["updated_at"] = uuid.New(), owner, now, now
	row, err := s.store.Create(ctx, medications, values)
	return fromRow(row.Data), err
}

func lock(ctx context.Context, tx database.DataStore, owner, id string) error {
	if !uuid.Valid(owner) || !uuid.Valid(id) {
		return ErrNotFound
	}
	locked, err := tx.UpdateMany(ctx, medications, ownedScope(owner, id), database.Record{"id": id})
	if err == nil && locked.Affected != 1 {
		err = ErrNotFound
	}
	return err
}

func (s *Service) Update(ctx context.Context, owner, id string, input Input) (Medication, error) {
	var result Medication
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		if err := lock(ctx, tx, owner, id); err != nil {
			return err
		}
		current, err := read(ctx, tx, owner, id)
		if err != nil {
			return err
		}
		values, err := input.record(false, current)
		if err != nil {
			return err
		}
		values["updated_at"] = s.clock().UTC()
		row, err := tx.UpdateByID(ctx, medications, id, values)
		if err == nil {
			result = fromRow(row.Data)
		}
		return err
	})
	return result, err
}

func (s *Service) Delete(ctx context.Context, owner, id string) error {
	if !uuid.Valid(owner) || !uuid.Valid(id) {
		return ErrNotFound
	}
	result, err := s.store.DeleteMany(ctx, medications, ownedScope(owner, id))
	if err == nil && result.Affected == 0 {
		return ErrNotFound
	}
	return err
}

func (input Input) record(create bool, current Medication) (database.Record, error) {
	values := make(database.Record)
	for _, field := range []struct {
		key      string
		value    resourcewire.Optional[*string]
		limit    int
		required bool
	}{{"name", input.Name, 255, true}, {"dosage", input.Dosage, 80, true},
		{"generic_name", input.GenericName, 255, false}, {"unit", input.Unit, 40, false}, {"notes", input.Notes, 2000, false}} {
		if !field.value.Set && !(create && (field.required || field.value.Value != nil)) {
			continue
		}
		value := field.value.Value
		if field.required && (value == nil || *value == "") || value != nil && !validText(*value, field.limit) {
			return nil, &InputError{Field: field.key}
		}
		values[field.key] = value
	}
	if input.Frequency.Set || create && input.Frequency.Value != nil {
		if input.Frequency.Value == nil || !validFrequency(*input.Frequency.Value) {
			return nil, &InputError{Field: "frequency"}
		}
		values["frequency"] = *input.Frequency.Value
	}
	if input.TimesOfDay.Set || create && input.TimesOfDay.Value != nil {
		times := input.TimesOfDay.Value
		if times == nil || len(times) > 1440 {
			return nil, &InputError{Field: "times_of_day"}
		}
		for _, value := range times {
			if _, err := time.Parse("15:04", value); err != nil || len(value) != 5 {
				return nil, &InputError{Field: "times_of_day"}
			}
		}
		encoded, err := resourcewire.JSONText(times, false)
		if err != nil {
			return nil, err
		}
		values["times_of_day"] = encoded
	}
	start, end := current.StartDate, current.EndDate
	for _, field := range []struct {
		key     string
		value   resourcewire.Optional[*string]
		current **string
	}{{"start_date", input.StartDate, &start}, {"end_date", input.EndDate, &end}} {
		if field.value.Set || create && field.value.Value != nil {
			candidate := field.value.Value
			if candidate != nil {
				if parsed, err := time.Parse(time.DateOnly, *candidate); err != nil || parsed.Year() < 1 {
					return nil, &InputError{Field: field.key}
				}
			}
			*field.current = candidate
			values[field.key] = candidate
		}
	}
	if start != nil && end != nil && *end < *start {
		return nil, &InputError{Field: "end_date"}
	}
	if !create && input.IsActive.Set {
		if input.IsActive.Value == nil {
			return nil, &InputError{Field: "is_active"}
		}
		values["is_active"] = *input.IsActive.Value
	}
	return values, nil
}
