// Package task implements owner-scoped tasks, completion and ordered updates.
package task

import (
	"context"
	"errors"
	"math"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

const table = "tasks"

var (
	ErrNotFound = errors.New("task: task not found")
	columns     = []string{"id", "title", "description", "priority", "due_date", "due_time", "parent_id",
		"recurrence_rule", "is_completed", "completed_at", "position", "created_at", "updated_at"}
	recurrence = regexp.MustCompile(`(?i)^every\s+[0-9]+\s+(day|week|month|year)s?$`)
)

type Task struct {
	ID             string  `json:"id"`
	Title          string  `json:"title"`
	Description    *string `json:"description"`
	Priority       int     `json:"priority"`
	DueDate        *string `json:"due_date"`
	DueTime        *string `json:"due_time"`
	ParentID       *string `json:"parent_id"`
	RecurrenceRule *string `json:"recurrence_rule"`
	Recurring      *string `json:"recurring"`
	Completed      bool    `json:"completed"`
	CompletedAt    *string `json:"completed_at"`
	Position       float64 `json:"position"`
	CreatedAt      string  `json:"created_at"`
	UpdatedAt      string  `json:"updated_at"`
}

type Optional[T any] = resourcewire.Optional[T]

type Input struct {
	Title          Optional[*string]  `json:"title"`
	Description    Optional[*string]  `json:"description"`
	ParentID       Optional[*string]  `json:"parent_id"`
	Priority       Optional[*float64] `json:"priority"`
	DueDate        Optional[*string]  `json:"due_date"`
	DueTime        Optional[*string]  `json:"due_time"`
	RecurrenceRule Optional[*string]  `json:"recurrence_rule"`
	Position       Optional[*float64] `json:"position"`
	Completed      Optional[*bool]    `json:"is_completed"`
}

type Query struct {
	ParentID  Optional[*string]
	Completed *bool
	DueDate   string
	Filter    string
	Limit     *int
	Offset    int
}

type Position struct {
	ID       string   `json:"id"`
	Position *float64 `json:"position"`
}

type InvalidInput struct{ Issues []validation.Issue }

func (*InvalidInput) Error() string { return "task: invalid input" }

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

func (s *Service) List(ctx context.Context, owner string, query Query) ([]Task, error) {
	if !uuid.Valid(owner) {
		return nil, ErrNotFound
	}
	where := []database.Condition{equal("owner_id", owner)}
	if query.ParentID.Set {
		if query.ParentID.Value == nil {
			where = append(where, database.Condition{Field: "parent_id", Operator: database.IsNull})
		} else if !uuid.Valid(*query.ParentID.Value) {
			return nil, &InvalidInput{Issues: []validation.Issue{issue("parent_id", "Invalid UUID", "invalid_format")}}
		} else {
			where = append(where, equal("parent_id", *query.ParentID.Value))
		}
	}
	if query.Completed != nil {
		where = append(where, equal("is_completed", *query.Completed))
	}
	if query.DueDate != "" {
		if !isDate(query.DueDate) {
			return nil, &InvalidInput{Issues: []validation.Issue{issue("due_date", "Invalid calendar date", "invalid_format")}}
		}
		where = append(where, equal("due_date", query.DueDate))
	}
	switch query.Filter {
	case "today":
		where = append(where, equal("due_date", s.clock().UTC().Format(time.DateOnly)), equal("is_completed", false))
	case "upcoming":
		where = append(where, database.Condition{Field: "due_date", Operator: database.IsNotNull}, equal("is_completed", false))
	case "":
	default:
		return nil, &InvalidInput{Issues: []validation.Issue{issue("filter", "Expected today or upcoming", "invalid_value")}}
	}
	sorting := []database.Order{{Field: "priority", Descending: true}, {Field: "position"}, {Field: "id"}}
	return selectTasks(ctx, s.store, where, sorting, query.Limit, query.Offset)
}

func (s *Service) Get(ctx context.Context, owner, id string) (Task, error) {
	return first(ctx, s.store, owner, id)
}

func (s *Service) Create(ctx context.Context, owner string, input Input) (Task, error) {
	if !uuid.Valid(owner) {
		return Task{}, ErrNotFound
	}
	values, invalid := input.values(true)
	if invalid != nil {
		return Task{}, invalid
	}
	id := uuid.New()
	now := s.clock().UTC()
	values["id"], values["owner_id"], values["created_at"], values["updated_at"] = id, owner, now, now
	var result Task
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		if _, err := tx.Create(ctx, table, values); err != nil {
			return err
		}
		created, err := first(ctx, tx, owner, id)
		result = created
		return err
	})
	return result, err
}

func (s *Service) Update(ctx context.Context, owner, id string, input Input) (Task, error) {
	if !uuid.Valid(owner) || !uuid.Valid(id) {
		return Task{}, ErrNotFound
	}
	values, invalid := input.values(false)
	if invalid != nil {
		return Task{}, invalid
	}
	var result Task
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		where := scope(owner, id)
		locked, err := tx.UpdateMany(ctx, table, where, database.Record{"id": id})
		if err != nil {
			return err
		}
		if locked.Affected != 1 {
			return ErrNotFound
		}
		previous, err := first(ctx, tx, owner, id)
		if err != nil {
			return err
		}
		if len(values) == 0 {
			result = previous
			return nil
		}
		now := s.clock().UTC()
		values["updated_at"] = now
		if input.Completed.Value != nil && previous.Completed != *input.Completed.Value {
			if *input.Completed.Value {
				values["completed_at"] = now
			} else {
				values["completed_at"] = nil
			}
		}
		if _, err := tx.UpdateMany(ctx, table, where, values); err != nil {
			return err
		}
		result, err = first(ctx, tx, owner, id)
		return err
	})
	return result, err
}

func (s *Service) Delete(ctx context.Context, owner, id string) error {
	if !uuid.Valid(owner) || !uuid.Valid(id) {
		return ErrNotFound
	}
	result, err := s.store.DeleteMany(ctx, table, scope(owner, id))
	if err != nil {
		return err
	}
	if result.Affected != 1 {
		return ErrNotFound
	}
	return nil
}

func (s *Service) Reorder(ctx context.Context, owner string, positions []Position) (int64, error) {
	if !uuid.Valid(owner) {
		return 0, ErrNotFound
	}
	if len(positions) == 0 {
		return 0, &InvalidInput{Issues: []validation.Issue{issue("tasks", "Expected at least one task", "too_small")}}
	}
	var issues []validation.Issue
	for index, position := range positions {
		field := "tasks." + strconv.Itoa(index)
		if !uuid.Valid(position.ID) {
			issues = append(issues, issue(field+".id", "Invalid UUID", "invalid_format"))
		}
		if position.Position == nil || !finite(*position.Position) {
			issues = append(issues, issue(field+".position", "Expected a number", "invalid_type"))
		}
	}
	if len(issues) != 0 {
		return 0, &InvalidInput{Issues: issues}
	}
	// A stable order prevents reversed batches deadlocking while retaining
	// the last supplied position when an ID appears more than once.
	ordered := slices.Clone(positions)
	slices.SortStableFunc(ordered, func(a, b Position) int { return strings.Compare(a.ID, b.ID) })
	var updated int64
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		now := s.clock().UTC()
		for _, position := range ordered {
			result, err := tx.UpdateMany(ctx, table, scope(owner, position.ID),
				database.Record{"position": *position.Position, "updated_at": now})
			if err != nil {
				return err
			}
			updated += result.Affected
		}
		return nil
	})
	if err != nil {
		return 0, err
	}
	return updated, nil
}

func (input Input) values(create bool) (database.Record, *InvalidInput) {
	data := make(database.Record)
	var issues []validation.Issue
	if create || input.Title.Set {
		if !input.Title.Set && input.Title.Value == nil {
			issues = append(issues, invalidType("title", "string", "undefined"))
		} else if input.Title.Value == nil {
			issues = append(issues, invalidType("title", "string", "null"))
		} else if *input.Title.Value == "" {
			issues = append(issues, issue("title", "Too small: expected string to have >=1 characters", "too_small"))
		} else if size(*input.Title.Value) > 1000 {
			issues = append(issues, issue("title", "Too big: expected string to have <=1000 characters", "too_big"))
		} else {
			data["title"] = *input.Title.Value
		}
	}
	if input.Priority.Set {
		if n := input.Priority.Value; n == nil {
			issues = append(issues, invalidType("priority", "number", "null"))
		} else {
			value, failures := validation.BoundedInteger("priority", *n, validation.IntegerBounds{Min: 1, Max: 4})
			issues = append(issues, failures...)
			data["priority"] = value
		}
	}
	if input.Position.Set {
		if n := input.Position.Value; n == nil || !finite(*n) {
			issues = append(issues, invalidType("position", "number", "null"))
		} else {
			data["position"] = *n
		}
	}
	for _, field := range []struct {
		name  string
		value Optional[*string]
		limit int
	}{{"description", input.Description, 10000}, {"due_time", input.DueTime, 8}, {"recurrence_rule", input.RecurrenceRule, 255}} {
		if !field.value.Set {
			continue
		}
		if field.value.Value == nil && field.name == "description" {
			issues = append(issues, invalidType(field.name, "string", "null"))
		} else if field.value.Value != nil && size(*field.value.Value) > field.limit {
			issues = append(issues, issue(field.name, "Too big: expected string to have <="+strconv.Itoa(field.limit)+" characters", "too_big"))
		} else {
			data[field.name] = field.value.Value
		}
	}
	if input.ParentID.Set {
		if input.ParentID.Value != nil && !taskUUID.MatchString(*input.ParentID.Value) {
			issues = append(issues, issue("parent_id", "Invalid UUID", "invalid_format"))
		} else {
			data["parent_id"] = input.ParentID.Value
		}
	}
	if input.DueDate.Set {
		if input.DueDate.Value != nil && !isDate(*input.DueDate.Value) {
			issues = append(issues, issue("due_date", "Invalid calendar date", "invalid_format"))
		} else {
			data["due_date"] = input.DueDate.Value
		}
	}
	if !create && input.Completed.Set {
		if input.Completed.Value == nil {
			issues = append(issues, invalidType("is_completed", "boolean", "null"))
		} else {
			data["is_completed"] = *input.Completed.Value
		}
	}
	if len(issues) != 0 {
		return nil, &InvalidInput{Issues: issues}
	}
	return data, nil
}

func first(ctx context.Context, store database.DataStore, owner, id string) (Task, error) {
	if !uuid.Valid(owner) || !uuid.Valid(id) {
		return Task{}, ErrNotFound
	}
	limit := 1
	rows, err := selectTasks(ctx, store, scope(owner, id), nil, &limit, 0)
	if err != nil {
		return Task{}, err
	}
	if len(rows) == 0 {
		return Task{}, ErrNotFound
	}
	return rows[0], nil
}

func selectTasks(ctx context.Context, store database.DataStore, where []database.Condition, order []database.Order, limit *int, offset int) ([]Task, error) {
	rows, err := store.FindMany(ctx, table, database.FindOptions{Select: columns, AsText: []string{"position", "due_date"},
		Where: where, Order: order, Limit: limit, Offset: offset,
	})
	if err != nil {
		return nil, err
	}
	tasks := make([]Task, 0, len(rows))
	for _, row := range rows {
		item, err := ToTask(row)
		if err != nil {
			return nil, err
		}
		tasks = append(tasks, item)
	}
	return tasks, nil
}

// ToTask projects a database row into the public task representation.
func ToTask(row database.Record) (Task, error) {
	result := Task{ID: resourcewire.ID(row["id"]), Priority: 4, ParentID: resourcewire.OptionalID(row["parent_id"]),
		Description: resourcewire.OptionalString(row["description"]), DueDate: resourcewire.OptionalString(row["due_date"]),
		DueTime: resourcewire.OptionalString(row["due_time"]), RecurrenceRule: resourcewire.OptionalString(row["recurrence_rule"]),
		Completed: resourcewire.Bool(row["is_completed"]), CompletedAt: resourcewire.OptionalTime(row["completed_at"]),
		CreatedAt: resourcewire.Time(row["created_at"]), UpdatedAt: resourcewire.Time(row["updated_at"])}
	result.Title, _ = row["title"].(string)
	switch number := row["priority"].(type) {
	case int:
		result.Priority = number
	case int64:
		result.Priority = int(number)
	case int32:
		result.Priority = int(number)
	case int16:
		result.Priority = int(number)
	}
	if result.Priority < 1 || result.Priority > 4 {
		result.Priority = 4
	}
	switch position := row["position"].(type) {
	case string:
		result.Position, _ = strconv.ParseFloat(position, 64)
	case float64:
		result.Position = position
	case int64:
		result.Position = float64(position)
	}
	if date, ok := row["due_date"].(time.Time); ok {
		formatted := date.Format(time.DateOnly)
		result.DueDate = &formatted
	}
	if result.DueDate != nil && len(*result.DueDate) > 10 {
		*result.DueDate = (*result.DueDate)[:10]
	}
	if result.RecurrenceRule != nil {
		if match := recurrence.FindStringSubmatch(*result.RecurrenceRule); len(match) > 0 {
			label := map[string]string{"day": "daily", "week": "weekly", "month": "monthly", "year": "yearly"}[strings.ToLower(match[1])]
			result.Recurring = &label
		}
	}
	if result.ID == "" || !finite(result.Position) {
		return Task{}, errors.New("task: malformed stored row")
	}
	return result, nil
}

func issue(field, message, code string) validation.Issue {
	return validation.Issue{Field: field, Message: message, Code: code}
}

func size(value string) int { return utf8.RuneCountInString(value) }

func finite(number float64) bool { return !math.IsNaN(number) && !math.IsInf(number, 0) }

func isDate(value string) bool {
	_, err := time.Parse(time.DateOnly, value)
	return err == nil
}

func scope(owner, id string) []database.Condition {
	return []database.Condition{equal("owner_id", owner), equal("id", id)}
}

func equal(field string, value any) database.Condition {
	return database.Condition{Field: field, Operator: database.Equal, Value: value}
}
