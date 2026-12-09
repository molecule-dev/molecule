// Package booking stores reservations and serializes conflicting changes.
package booking

import (
	"context"
	"errors"
	"math"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const table = "bookings"
const LockTable = "booking_locks"
const LockCount = resourcewire.LockShardCount

var (
	ErrNotFound  = errors.New("booking: booking not found")
	ErrForbidden = errors.New("booking: booking belongs to another account")
	ErrConflict  = errors.New("booking: requested time slot overlaps an existing booking")
	ErrRequired  = errors.New("booking: required booking fields are missing")
	ErrDuration  = errors.New("booking: invalid duration")
	ErrDate      = errors.New("booking: invalid date")
	ErrStartTime = errors.New("booking: start time is required")
)

type Status string

const (
	Pending   Status = "pending"
	Confirmed Status = "confirmed"
	Cancelled Status = "cancelled"
	Completed Status = "completed"
	NoShow    Status = "no-show"
)

func (s Status) Valid() bool {
	switch s {
	case Pending, Confirmed, Cancelled, Completed, NoShow:
		return true
	default:
		return false
	}
}

// Statuses returns all booking lifecycle statuses in declaration order.
func Statuses() []Status { return []Status{Pending, Confirmed, Cancelled, Completed, NoShow} }

type TransitionError struct{ Status Status }

func (*TransitionError) Error() string { return "booking: invalid lifecycle transition" }

type Booking struct {
	ID           string          `json:"id"`
	UserID       string          `json:"userId"`
	ResourceType string          `json:"resourceType"`
	ResourceID   string          `json:"resourceId"`
	Status       Status          `json:"status"`
	StartTime    string          `json:"startTime"`
	EndTime      string          `json:"endTime"`
	Duration     int             `json:"duration"`
	Notes        string          `json:"notes,omitempty"`
	Metadata     *map[string]any `json:"metadata,omitempty"`
	CreatedAt    string          `json:"createdAt"`
	UpdatedAt    string          `json:"updatedAt"`
}

type Create struct {
	ResourceType string         `json:"resourceType"`
	ResourceID   string         `json:"resourceId"`
	StartTime    string         `json:"startTime"`
	Duration     *int           `json:"duration"`
	Notes        *string        `json:"notes"`
	Metadata     map[string]any `json:"metadata"`
}

type Reschedule struct {
	StartTime string `json:"startTime"`
	Duration  *int   `json:"duration"`
}

type Query struct {
	Status      Status
	From, To    string
	Page, Limit int
}

type Page struct {
	Data  []Booking `json:"data"`
	Total int64     `json:"total"`
	Page  int       `json:"page"`
	Limit int       `json:"limit"`
}

type Slot struct {
	StartTime string `json:"startTime"`
	EndTime   string `json:"endTime"`
	Available bool   `json:"available"`
}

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

func reference(value string) bool {
	return strings.TrimSpace(value) != "" && resourcewire.ReferenceSegment(value) && !strings.ContainsRune(value, 0)
}

func field(name string, value any) database.Condition {
	return database.Condition{Field: name, Operator: database.Equal, Value: value}
}

func timeFilter(name string, operator database.Operator, date time.Time) database.Condition {
	return database.Condition{Field: name, Operator: operator, Value: date, Chronological: true}
}

func dates(value string) (time.Time, error) {
	date, err := time.Parse(time.RFC3339Nano, value)
	if err != nil {
		date, err = time.Parse(time.DateOnly, value)
	}
	if err != nil || date.UTC().Year() < 1 || date.UTC().Year() >= 10000 {
		return time.Time{}, ErrDate
	}
	return date.UTC().Truncate(time.Millisecond), nil
}

const maxDuration = int((1<<63 - 1) / time.Minute)

func endTime(start time.Time, minutes int) (time.Time, error) {
	if minutes < 1 {
		return time.Time{}, ErrDuration
	}
	return shiftMinutes(start, minutes)
}

func shiftMinutes(start time.Time, minutes int) (time.Time, error) {
	if minutes < -maxDuration || minutes > maxDuration {
		return time.Time{}, ErrDuration
	}
	end := start.Add(time.Duration(minutes) * time.Minute)
	if end.Year() < 1 || end.Year() >= 10000 {
		return time.Time{}, ErrDuration
	}
	return end, nil
}

// ComputeEndTime returns the ISO 8601 end of a booking.
func ComputeEndTime(start string, durationMinutes int) (string, error) {
	date, err := dates(start)
	if err != nil {
		return "", err
	}
	end, err := shiftMinutes(date, durationMinutes)
	if err != nil {
		return "", err
	}
	return resourcewire.Time(end), nil
}

func mutex(ctx context.Context, tx database.DataStore, kind, id string) error {
	return resourcewire.LockShard(ctx, tx, LockTable, kind+"\x00"+id)
}

func resource(kind, id string) []database.Condition {
	return []database.Condition{field("resourceType", kind), field("resourceId", id),
		{Field: "status", Operator: database.NotEqual, Value: Cancelled}}
}

func overlaps(ctx context.Context, tx database.DataStore, kind, resourceID, exclude string, start, end time.Time) (bool, error) {
	where := append(resource(kind, resourceID), timeFilter("startTime", database.Less, end), timeFilter("endTime", database.Greater, start))
	if exclude != "" {
		where = append(where, database.Condition{Field: "id", Operator: database.NotEqual, Value: exclude})
	}
	row, err := tx.FindOne(ctx, table, where)
	return row != nil, err
}

func (s *Service) Create(ctx context.Context, user string, input Create) (Booking, error) {
	if !reference(user) || !reference(input.ResourceType) || !reference(input.ResourceID) || input.StartTime == "" || input.Duration == nil {
		return Booking{}, ErrRequired
	}
	start, err := dates(input.StartTime)
	if err != nil {
		return Booking{}, err
	}
	end, err := endTime(start, *input.Duration)
	if err != nil {
		return Booking{}, err
	}
	metadata, err := resourcewire.JSONText(input.Metadata, input.Metadata == nil)
	if err != nil {
		return Booking{}, err
	}
	var result Booking
	err = s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		if err := mutex(ctx, tx, input.ResourceType, input.ResourceID); err != nil {
			return err
		}
		conflict, err := overlaps(ctx, tx, input.ResourceType, input.ResourceID, "", start, end)
		if err != nil {
			return err
		}
		if conflict {
			return ErrConflict
		}
		now := s.clock().UTC()
		row, err := tx.Create(ctx, table, database.Record{"id": uuid.New(), "userId": user, "resourceType": input.ResourceType,
			"resourceId": input.ResourceID, "status": Pending, "startTime": start, "endTime": end, "duration": *input.Duration,
			"notes": input.Notes, "metadata": metadata, "createdAt": now, "updatedAt": now})
		if err == nil {
			result = fromRow(row.Data)
		}
		return err
	})
	return result, err
}

func lookup(ctx context.Context, tx database.DataStore, user, id string) (Booking, error) {
	if !uuid.Valid(id) {
		return Booking{}, ErrNotFound
	}
	row, err := tx.FindByID(ctx, table, id)
	if err != nil {
		return Booking{}, err
	}
	if row == nil {
		return Booking{}, ErrNotFound
	}
	booking := fromRow(row)
	if booking.UserID != user || !reference(user) {
		return Booking{}, ErrForbidden
	}
	return booking, nil
}

func (s *Service) Read(ctx context.Context, user, id string) (Booking, error) {
	return lookup(ctx, s.store, user, id)
}

func (s *Service) List(ctx context.Context, user string, query Query) (Page, error) {
	if !reference(user) {
		return Page{}, ErrForbidden
	}
	if query.Page < 1 {
		query.Page = 1
	}
	if query.Limit == 0 {
		query.Limit = 20
	}
	query.Limit = min(100, max(1, query.Limit))
	result := Page{Data: []Booking{}, Page: query.Page, Limit: query.Limit}
	where := []database.Condition{field("userId", user)}
	if query.Status.Valid() {
		where = append(where, field("status", query.Status))
	}
	for _, rangeEnd := range []struct {
		value string
		op    database.Operator
	}{{query.From, database.AtLeast}, {query.To, database.AtMost}} {
		if rangeEnd.value != "" {
			date, err := dates(rangeEnd.value)
			if err != nil {
				return Page{}, err
			}
			where = append(where, timeFilter("startTime", rangeEnd.op, date))
		}
	}
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		var err error
		result.Total, err = tx.Count(ctx, table, where)
		if err != nil || query.Page-1 > math.MaxInt/query.Limit || int64(query.Page-1)*int64(query.Limit) >= result.Total {
			return err
		}
		rows, err := tx.FindMany(ctx, table, database.FindOptions{Where: where, Limit: &query.Limit, Offset: (query.Page - 1) * query.Limit,
			Order: []database.Order{{Field: "startTime", Descending: true, Chronological: true}, {Field: "id"}}})
		if err != nil {
			return err
		}
		for _, row := range rows {
			result.Data = append(result.Data, fromRow(row))
		}
		return nil
	})
	return result, err
}

func fromRow(row database.Record) Booking {
	text := func(key string) string { value, _ := row[key].(string); return value }
	metadata, _ := resourcewire.DecodeJSON[*map[string]any](row["metadata"])
	var duration int
	switch value := row["duration"].(type) {
	case int64:
		duration = int(value)
	case int32:
		duration = int(value)
	case int:
		duration = value
	}
	return Booking{ID: resourcewire.ID(row["id"]), UserID: text("userId"), ResourceType: text("resourceType"), ResourceID: text("resourceId"),
		Status: Status(text("status")), StartTime: resourcewire.Time(row["startTime"]), EndTime: resourcewire.Time(row["endTime"]),
		Duration: duration, Notes: text("notes"), Metadata: metadata, CreatedAt: resourcewire.Time(row["createdAt"]), UpdatedAt: resourcewire.Time(row["updatedAt"])}
}
