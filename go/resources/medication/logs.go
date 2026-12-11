package medication

import (
	"context"
	"errors"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

func logFromRow(row database.Record) Log {
	return Log{ID: resourcewire.ID(row["id"]), MedicationID: resourcewire.ID(row["medication_id"]), OwnerID: resourcewire.ID(row["owner_id"]),
		TakenAt: resourcewire.Time(row["taken_at"]), Status: Status(text(row, "status")), Notes: resourcewire.OptionalString(row["notes"]),
		CreatedAt: resourcewire.Time(row["created_at"])}
}

func (s *Service) Log(ctx context.Context, owner, id string, input LogInput) (Log, error) {
	now := s.clock().UTC()
	takenAt := now
	if input.TakenAt.Set || input.TakenAt.Value != nil {
		if input.TakenAt.Value == nil {
			return Log{}, &InputError{Field: "taken_at"}
		}
		var err error
		takenAt, err = timestamp(*input.TakenAt.Value, "taken_at")
		if err != nil {
			return Log{}, err
		}
	}
	status := Taken
	if input.Status.Set || input.Status.Value != nil {
		if input.Status.Value == nil || !validStatus(*input.Status.Value) {
			return Log{}, &InputError{Field: "status"}
		}
		status = *input.Status.Value
	}
	if input.Notes != nil && !validText(*input.Notes, 2000) {
		return Log{}, &InputError{Field: "notes"}
	}
	var result Log
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		if err := lock(ctx, tx, owner, id); err != nil {
			return err
		}
		row, err := tx.Create(ctx, logs, database.Record{"id": uuid.New(), "medication_id": id, "owner_id": owner,
			"taken_at": takenAt, "status": status, "notes": input.Notes, "created_at": now})
		if err == nil {
			result = logFromRow(row.Data)
		}
		return err
	})
	return result, err
}

func (s *Service) Logs(ctx context.Context, owner, id string, query Window) ([]Log, error) {
	if _, err := s.Read(ctx, owner, id); err != nil {
		return nil, err
	}
	where := []database.Condition{eq("medication_id", id), eq("owner_id", owner)}
	for _, bound := range []struct {
		value, field string
		operator     database.Operator
	}{{query.From, "from", database.AtLeast}, {query.To, "to", database.AtMost}} {
		if bound.value != "" {
			at, err := timestamp(bound.value, bound.field)
			if err != nil {
				return nil, err
			}
			where = append(where, database.Condition{Field: "taken_at", Operator: bound.operator, Value: at, Chronological: true})
		}
	}
	limit := query.Limit
	if limit == 0 {
		limit = 200
	}
	if limit < 1 || limit > 1000 {
		return nil, &InputError{Field: "limit"}
	}
	rows, err := s.store.FindMany(ctx, logs, database.FindOptions{Where: where, Limit: &limit,
		Order: []database.Order{{Field: "taken_at", Chronological: true, Descending: true}, {Field: "id"}}})
	if err != nil {
		return nil, err
	}
	result := make([]Log, 0, len(rows))
	for _, row := range rows {
		result = append(result, logFromRow(row))
	}
	return result, nil
}

func (s *Service) Adherence(ctx context.Context, owner string, query Window) (Adherence, error) {
	if !uuid.Valid(owner) {
		return Adherence{}, ErrOwner
	}
	now := s.clock().UTC()
	from, to := now.Add(-30*24*time.Hour), now
	for _, bound := range []struct {
		value, field string
		at           *time.Time
	}{{query.From, "from", &from}, {query.To, "to", &to}} {
		if bound.value != "" {
			point, err := timestamp(bound.value, bound.field)
			if err != nil {
				return Adherence{}, err
			}
			*bound.at = point
		}
	}
	takenAt := database.TimestampExpression(s.pool, `"taken_at"`)
	minimum, maximum := database.TimestampExpression(s.pool, "$2"), database.TimestampExpression(s.pool, "$3")
	rows, err := s.pool.Query(ctx, `SELECT COUNT(*), COALESCE(SUM(CASE WHEN "status" = 'taken' THEN 1 ELSE 0 END), 0)
		FROM "medication_logs" WHERE "owner_id"=$1 AND `+takenAt+" >= "+minimum+" AND "+takenAt+" <= "+maximum, owner, from, to)
	if err != nil {
		return Adherence{}, err
	}
	if len(rows.Values) != 1 || len(rows.Values[0]) != 2 {
		return Adherence{}, errors.New("medication: invalid adherence aggregate")
	}
	total, totalOK := rows.Values[0][0].(int64)
	taken, takenOK := rows.Values[0][1].(int64)
	if !totalOK || !takenOK || taken < 0 || total < taken {
		return Adherence{}, errors.New("medication: invalid adherence counts")
	}
	result := Adherence{Taken: taken, Total: total}
	if total > 0 {
		result.Rate = float64(taken) / float64(total)
	}
	return result, nil
}
