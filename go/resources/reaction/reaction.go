// Package reaction manages idempotent reactions scoped to a parent and actor.
package reaction

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"time"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/infrastructure/resource"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const table = "reactions"

var (
	ErrParent       = errors.New("reaction: parent not found")
	ErrKind         = errors.New("reaction: unsupported reaction length")
	ErrUnauthorized = errors.New("reaction: authentication required")
)

var defaults = []string{"like", "love", "laugh", "wow", "sad", "angry"}

func DefaultTypes() []string { return slices.Clone(defaults) }

// ParseAdd validates the creation envelope and discards unknown fields.
func ParseAdd(body json.RawMessage) (string, []string) {
	if received := resourcewire.JSONType(body); received != "object" {
		return "", []string{": Invalid input: expected object, received " + received}
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(body, &fields); err != nil {
		return "", []string{": Invalid input: expected object"}
	}
	value, issues := resourcewire.ReadStringField("type", fields["type"], 1, 50)
	if len(issues) != 0 {
		return "", issues
	}
	return *value, nil
}

type Reaction struct {
	ID           string `json:"id"`
	ResourceType string `json:"resourceType"`
	ResourceID   string `json:"resourceId"`
	UserID       string `json:"userId"`
	Type         string `json:"type"`
	CreatedAt    string `json:"createdAt"`
	UpdatedAt    string `json:"updatedAt"`
}

type Summary struct {
	Total         int            `json:"total"`
	Counts        map[string]int `json:"counts"`
	UserReactions []string       `json:"userReactions"`
}

type Service struct {
	store  database.TransactionalDataStore
	access resource.Access
	clock  func() time.Time
}

func New(store database.TransactionalDataStore, access resource.Access, clock func() time.Time) *Service {
	if clock == nil {
		clock = time.Now
	}
	return &Service{store: store, access: access, clock: clock}
}

func (s *Service) Add(ctx context.Context, parent resource.AccessRequest, kind string) (Reaction, error) {
	if !uuid.Valid(parent.ViewerID) {
		return Reaction{}, ErrUnauthorized
	}
	if !validKind(kind) {
		return Reaction{}, ErrKind
	}
	parent.Action = resource.Create
	for range 3 {
		var result Reaction
		err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
			locked, err := resourcewire.LockOwner(ctx, tx, parent.ViewerID)
			if err != nil {
				return err
			}
			if !locked {
				return ErrUnauthorized
			}
			scope, allowed := s.access.Authorize(ctx, tx, parent)
			if !allowed {
				return ErrParent
			}
			where := append(conditions(scope), equal("userId", scope.ViewerID), equal("type", kind))
			row, err := tx.FindOne(ctx, table, where)
			if err != nil {
				return err
			}
			if row == nil {
				now := s.clock().UTC()
				created, err := tx.Create(ctx, table, database.Record{"id": uuid.New(), "resourceType": scope.ResourceType, "resourceId": scope.ResourceID,
					"userId": scope.ViewerID, "type": kind, "createdAt": now, "updatedAt": now})
				if err != nil {
					return err
				}
				row = created.Data
			}
			result = fromRecord(row)
			return nil
		})
		var unique *database.UniqueViolation
		if !errors.As(err, &unique) {
			return result, err
		}
	}
	return Reaction{}, errors.New("reaction: concurrent reaction remained unresolved")
}

func (s *Service) Remove(ctx context.Context, parent resource.AccessRequest, kind string) error {
	if !uuid.Valid(parent.ViewerID) {
		return ErrUnauthorized
	}
	parent.Action = resource.Read
	return s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		scope, allowed := s.access.Authorize(ctx, tx, parent)
		if !allowed {
			return ErrParent
		}
		where := append(conditions(scope), equal("userId", scope.ViewerID))
		if kind != "" {
			where = append(where, equal("type", kind))
		}
		_, err := tx.DeleteMany(ctx, table, where)
		return err
	})
}

func (s *Service) Summary(ctx context.Context, parent resource.AccessRequest) (Summary, error) {
	parent.Action = resource.Read
	var result Summary
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		scope, allowed := s.access.Authorize(ctx, tx, parent)
		if !allowed {
			return ErrParent
		}
		rows, err := tx.FindMany(ctx, table, database.FindOptions{Select: []string{"userId", "type"}, Where: conditions(scope),
			Order: []database.Order{{Field: "createdAt", Chronological: true}, {Field: "id"}}})
		if err != nil {
			return err
		}
		result = Summary{Total: len(rows), Counts: make(map[string]int), UserReactions: []string{}}
		for _, row := range rows {
			kind := text(row["type"])
			result.Counts[kind]++
			if parent.ViewerID != "" && resourcewire.ID(row["userId"]) == parent.ViewerID {
				result.UserReactions = append(result.UserReactions, kind)
			}
		}
		return nil
	})
	return result, err
}

// Counts returns the per-kind counts using the same parent access rules as Summary.
func (s *Service) Counts(ctx context.Context, parent resource.AccessRequest) (map[string]int, error) {
	summary, err := s.Summary(ctx, parent)
	return summary.Counts, err
}

func (s *Service) ForUser(ctx context.Context, parent resource.AccessRequest) ([]Reaction, error) {
	if !uuid.Valid(parent.ViewerID) {
		return nil, ErrUnauthorized
	}
	parent.Action = resource.Read
	var result []Reaction
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		scope, allowed := s.access.Authorize(ctx, tx, parent)
		if !allowed {
			return ErrParent
		}
		rows, err := tx.FindMany(ctx, table, database.FindOptions{Where: append(conditions(scope), equal("userId", scope.ViewerID)),
			Order: []database.Order{{Field: "createdAt", Chronological: true}, {Field: "id"}}})
		if err != nil {
			return err
		}
		result = make([]Reaction, 0, len(rows))
		for _, row := range rows {
			result = append(result, fromRecord(row))
		}
		return nil
	})
	return result, err
}

func conditions(parent resource.AccessRequest) []database.Condition {
	return []database.Condition{equal("resourceType", parent.ResourceType), equal("resourceId", parent.ResourceID)}
}

func validKind(kind string) bool {
	return kind != "" && utf8.ValidString(kind) && utf8.RuneCountInString(kind) <= 50
}

func fromRecord(row database.Record) Reaction {
	return Reaction{ID: resourcewire.ID(row["id"]), ResourceType: text(row["resourceType"]), ResourceID: text(row["resourceId"]),
		UserID: resourcewire.ID(row["userId"]), Type: text(row["type"]), CreatedAt: resourcewire.Time(row["createdAt"]), UpdatedAt: resourcewire.Time(row["updatedAt"])}
}

func equal(field, value string) database.Condition {
	return database.Condition{Field: field, Operator: database.Equal, Value: value}
}

func text(value any) string { str, _ := value.(string); return str }
