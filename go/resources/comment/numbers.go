package comment

import (
	"context"
	"errors"
	"maps"
	"slices"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/infrastructure/resource"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const numbersTable = "comment_numbers"
const sequenceTable = "comment_number_sequence"
const numberMax = 2147483647

func allocate(ctx context.Context, tx database.DataStore, comment string) (int64, error) {
	const sequence = "comments"
	lock, err := tx.UpdateMany(ctx, sequenceTable, []database.Condition{equal("id", sequence)}, database.Record{"id": sequence})
	if err != nil {
		return 0, err
	}
	if lock.Affected != 1 {
		return 0, errors.New("comment: numbering sequence is unavailable")
	}
	if existing, err := tx.FindOne(ctx, numbersTable, []database.Condition{equal("commentId", comment)}); err != nil || existing != nil {
		return whole(existing["number"]), err
	}
	current, err := tx.FindByID(ctx, sequenceTable, sequence)
	if err != nil {
		return 0, err
	}
	one := 1
	rows, err := tx.FindMany(ctx, numbersTable, database.FindOptions{Select: []string{"number"},
		Order: []database.Order{{Field: "number", Descending: true}}, Limit: &one})
	if err != nil {
		return 0, err
	}
	last := whole(current["lastNumber"])
	if len(rows) > 0 {
		last = max(last, whole(rows[0]["number"]))
	}
	if last >= numberMax {
		return 0, errors.New("comment: positive comment numbers exhausted")
	}
	next := last + 1
	if _, err := tx.UpdateByID(ctx, sequenceTable, sequence, database.Record{"lastNumber": next}); err != nil {
		return 0, err
	}
	if _, err := tx.Create(ctx, numbersTable, database.Record{"number": next, "commentId": comment}); err != nil {
		return 0, err
	}
	return next, nil
}

// Number assigns a stable identity to an existing import the caller owns or moderates.
func (s *Service) Number(ctx context.Context, viewer, id string) (int64, error) {
	if !uuid.Valid(viewer) {
		return 0, ErrUnauthorized
	}
	if !uuid.Valid(id) {
		return 0, ErrNotFound
	}
	for range 3 {
		var number int64
		err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
			entry, err := lookup(ctx, tx, id)
			if err != nil {
				return err
			}
			if (entry.UserID == nil || *entry.UserID != viewer) && !s.access.AllowsStored(ctx, tx, entry.parent(viewer, resource.Moderate)) {
				return ErrNotFound
			}
			if !s.access.AllowsStored(ctx, tx, entry.parent(viewer, resource.Read)) {
				return ErrNotFound
			}
			lock, err := tx.UpdateMany(ctx, table, []database.Condition{equal("id", id)}, database.Record{"id": id})
			if err != nil {
				return err
			}
			if lock.Affected != 1 {
				return ErrNotFound
			}
			number, err = allocate(ctx, tx, id)
			return err
		})
		var unique *database.UniqueViolation
		if !errors.As(err, &unique) {
			return number, err
		}
	}
	return 0, errors.New("comment: concurrent numbering remained unresolved")
}

func (s *Service) ByNumber(ctx context.Context, viewer string, number int64) (Comment, error) {
	if number < 1 || number > numberMax {
		return Comment{}, ErrNotFound
	}
	var comment Comment
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		row, err := tx.FindOne(ctx, numbersTable, []database.Condition{equal("number", number)})
		if err != nil {
			return err
		}
		if row == nil {
			return ErrNotFound
		}
		comment, err = s.read(ctx, tx, viewer, resourcewire.ID(row["commentId"]))
		if err != nil {
			return err
		}
		comment.Number = &number
		return s.hydrateAuthors(ctx, tx, []*Comment{&comment})
	})
	return comment, err
}

// Numbers returns stable numbers only for comments the viewer can read.
// Imports that have yet to be numbered are omitted.
func (s *Service) Numbers(ctx context.Context, viewer string, ids []string) (map[string]int64, error) {
	if viewer != "" && !uuid.Valid(viewer) {
		return nil, ErrUnauthorized
	}
	for _, id := range ids {
		if !uuid.Valid(id) {
			return nil, ErrInput
		}
	}
	result := make(map[string]int64)
	if len(ids) == 0 {
		return result, nil
	}
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		const batchSize = 500
		for batch := range slices.Chunk(ids, batchSize) {
			rows, err := tx.FindMany(ctx, table, database.FindOptions{
				Select: []string{"id", "resourceType", "resourceId"},
				Where:  []database.Condition{{Field: "id", Operator: database.In, Value: batch}},
			})
			if err != nil {
				return err
			}
			visible := make([]string, 0, len(rows))
			for _, row := range rows {
				item := fromRecord(row)
				if s.access.AllowsStored(ctx, tx, item.parent(viewer, resource.Read)) {
					visible = append(visible, item.ID)
				}
			}
			numbers, err := readNumbers(ctx, tx, visible)
			if err != nil {
				return err
			}
			maps.Copy(result, numbers)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return result, nil
}

func readNumbers(ctx context.Context, tx database.DataStore, ids []string) (map[string]int64, error) {
	if len(ids) == 0 {
		return map[string]int64{}, nil
	}
	rows, err := tx.FindMany(ctx, numbersTable, database.FindOptions{Where: []database.Condition{{Field: "commentId", Operator: database.In, Value: ids}}})
	if err != nil {
		return nil, err
	}
	out := make(map[string]int64, len(rows))
	for _, row := range rows {
		out[resourcewire.ID(row["commentId"])] = whole(row["number"])
	}
	return out, nil
}

func whole(value any) int64 {
	switch number := value.(type) {
	case int64:
		return number
	case int32:
		return int64(number)
	default:
		return 0
	}
}
