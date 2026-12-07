// Package review stores star ratings, review text, and idempotent helpful votes.
package review

import (
	"context"
	"errors"
	"math"
	"time"
	"unicode/utf16"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/infrastructure/resource"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const reviews, votes = "reviews", "review_helpful"

var (
	ErrNotFound     = errors.New("review: resource not found")
	ErrUnauthorized = errors.New("review: authentication required")
	ErrInput        = errors.New("review: invalid rating, title or body")
)

type Review struct {
	ID           string `json:"id"`
	ResourceType string `json:"resourceType"`
	ResourceID   string `json:"resourceId"`
	UserID       string `json:"userId"`
	Rating       int    `json:"rating"`
	Title        string `json:"title"`
	Body         string `json:"body"`
	Helpful      int    `json:"helpful"`
	CreatedAt    string `json:"createdAt"`
	UpdatedAt    string `json:"updatedAt"`
}

type Input struct {
	Rating *int
	Title  *string
	Body   *string
}

type Query struct {
	Limit, Offset     int
	SortBy, Direction string
}

type Page struct {
	Data   []Review `json:"data"`
	Total  int64    `json:"total"`
	Limit  int      `json:"limit"`
	Offset int      `json:"offset"`
}

type Rating struct {
	Average      float64       `json:"average"`
	Count        int64         `json:"count"`
	Distribution map[int]int64 `json:"distribution"`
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
	return &Service{store, access, clock}
}

func (s *Service) Create(ctx context.Context, parent resource.AccessRequest, input Input) (Review, error) {
	if !uuid.Valid(parent.ViewerID) {
		return Review{}, ErrUnauthorized
	}
	if input.Rating == nil || input.Title == nil || input.Body == nil || !valid(input) {
		return Review{}, ErrInput
	}
	parent.Action = resource.Create
	var result Review
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		scope, allowed := s.access.Authorize(ctx, tx, parent)
		if !allowed {
			return ErrNotFound
		}
		now := s.clock().UTC()
		row, err := tx.Create(ctx, reviews, database.Record{"id": uuid.New(), "resourceType": scope.ResourceType, "resourceId": scope.ResourceID,
			"userId": scope.ViewerID, "rating": *input.Rating, "title": *input.Title, "body": *input.Body, "helpful": 0, "createdAt": now, "updatedAt": now})
		if err == nil {
			result = fromRow(row.Data)
		}
		return err
	})
	return result, err
}

func (s *Service) Read(ctx context.Context, viewer, id string) (Review, error) {
	var result Review
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		entry, err := s.lookup(ctx, tx, viewer, id)
		result = entry
		return err
	})
	return result, err
}

func (s *Service) Update(ctx context.Context, viewer, id string, input Input) (Review, error) {
	if !uuid.Valid(viewer) {
		return Review{}, ErrUnauthorized
	}
	if !valid(input) {
		return Review{}, ErrInput
	}
	var result Review
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		entry, err := s.lookup(ctx, tx, viewer, id)
		if err != nil {
			return err
		}
		if entry.UserID != viewer {
			return ErrNotFound
		}
		values := database.Record{"updatedAt": s.clock().UTC()}
		if input.Rating != nil {
			values["rating"] = *input.Rating
		}
		if input.Title != nil {
			values["title"] = *input.Title
		}
		if input.Body != nil {
			values["body"] = *input.Body
		}
		change, err := tx.UpdateByID(ctx, reviews, id, values)
		if err != nil {
			return err
		}
		if change.Data == nil {
			return ErrNotFound
		}
		result = fromRow(change.Data)
		return nil
	})
	return result, err
}

func (s *Service) Delete(ctx context.Context, viewer, id string) error {
	if !uuid.Valid(viewer) {
		return ErrUnauthorized
	}
	return s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		entry, err := s.lookup(ctx, tx, viewer, id)
		if err != nil {
			return err
		}
		if entry.UserID != viewer {
			return ErrNotFound
		}
		deleted, err := tx.DeleteMany(ctx, reviews, []database.Condition{equal("id", id), equal("userId", viewer)})
		if err == nil && deleted.Affected != 1 {
			return ErrNotFound
		}
		return err
	})
}

func (s *Service) List(ctx context.Context, parent resource.AccessRequest, query Query) (Page, error) {
	parent.Action = resource.Read
	if query.Limit == 0 {
		query.Limit = 20
	}
	query.Limit, query.Offset = min(500, max(1, query.Limit)), max(0, query.Offset)
	switch query.SortBy {
	case "rating", "helpful":
	default:
		query.SortBy = "createdAt"
	}
	desc := query.Direction != "asc"
	out := Page{Data: []Review{}, Limit: query.Limit, Offset: query.Offset}
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		scope, allowed := s.access.Authorize(ctx, tx, parent)
		if !allowed {
			return ErrNotFound
		}
		conditions := filter(scope)
		rows, err := tx.FindMany(ctx, reviews, database.FindOptions{Where: conditions,
			Order: []database.Order{{Field: query.SortBy, Descending: desc, Chronological: query.SortBy == "createdAt"}, {Field: "id"}},
			Limit: &query.Limit, Offset: query.Offset})
		if err != nil {
			return err
		}
		for _, row := range rows {
			out.Data = append(out.Data, fromRow(row))
		}
		out.Total, err = tx.Count(ctx, reviews, conditions)
		return err
	})
	return out, err
}

func (s *Service) Rating(ctx context.Context, parent resource.AccessRequest) (Rating, error) {
	parent.Action = resource.Read
	out := Rating{Distribution: map[int]int64{1: 0, 2: 0, 3: 0, 4: 0, 5: 0}}
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		scope, allowed := s.access.Authorize(ctx, tx, parent)
		if !allowed {
			return ErrNotFound
		}
		rows, err := tx.FindMany(ctx, reviews, database.FindOptions{Where: filter(scope), Select: []string{"rating"}})
		if err != nil {
			return err
		}
		var sum int64
		for _, row := range rows {
			value := number(row["rating"])
			if value < 1 || value > 5 {
				return errors.New("review: invalid stored rating")
			}
			out.Count++
			out.Distribution[value]++
			sum += int64(value)
		}
		if out.Count > 0 {
			out.Average = math.Round(float64(sum)*10/float64(out.Count)) / 10
		}
		return nil
	})
	return out, err
}

func (s *Service) MarkHelpful(ctx context.Context, viewer, id string) error {
	if !uuid.Valid(viewer) {
		return ErrUnauthorized
	}
	if !uuid.Valid(id) {
		return nil
	}
	return s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		lock, err := tx.UpdateMany(ctx, reviews, []database.Condition{equal("id", id)}, database.Record{"id": id})
		if err != nil || lock.Affected == 0 {
			return err
		}
		entry, err := s.lookup(ctx, tx, viewer, id)
		if err != nil {
			return err
		}
		where := []database.Condition{equal("reviewId", id), equal("userId", viewer)}
		current, err := tx.FindOne(ctx, votes, where)
		if err != nil || current != nil {
			return err
		}
		if _, err := tx.Create(ctx, votes, database.Record{"reviewId": id, "userId": viewer, "createdAt": s.clock().UTC()}); err != nil {
			return err
		}
		_, err = tx.UpdateByID(ctx, reviews, id, database.Record{"helpful": entry.Helpful + 1})
		return err
	})
}

func (s *Service) lookup(ctx context.Context, tx database.DataStore, viewer, id string) (Review, error) {
	if !uuid.Valid(id) {
		return Review{}, ErrNotFound
	}
	record, err := tx.FindByID(ctx, reviews, id)
	if err != nil {
		return Review{}, err
	}
	entry := fromRow(record)
	parent := resource.AccessRequest{ViewerID: viewer, ResourceType: entry.ResourceType, ResourceID: entry.ResourceID, Action: resource.Read}
	if record == nil || !s.access.AllowsStored(ctx, tx, parent) {
		return Review{}, ErrNotFound
	}
	return entry, nil
}

func filter(scope resource.AccessRequest) []database.Condition {
	return []database.Condition{equal("resourceType", scope.ResourceType), equal("resourceId", scope.ResourceID)}
}

func equal(field string, value any) database.Condition {
	return database.Condition{Field: field, Operator: database.Equal, Value: value}
}

func valid(input Input) bool {
	return (input.Rating == nil || *input.Rating >= 1 && *input.Rating <= 5) &&
		(input.Title == nil || *input.Title != "" && len(utf16.Encode([]rune(*input.Title))) <= 200) &&
		(input.Body == nil || *input.Body != "" && len(utf16.Encode([]rune(*input.Body))) <= 10000)
}

func fromRow(row database.Record) Review {
	return Review{
		ID: resourcewire.ID(row["id"]), ResourceType: text(row["resourceType"]), ResourceID: text(row["resourceId"]),
		UserID: resourcewire.ID(row["userId"]), Rating: number(row["rating"]), Title: text(row["title"]),
		Body: text(row["body"]), Helpful: number(row["helpful"]), CreatedAt: resourcewire.Time(row["createdAt"]),
		UpdatedAt: resourcewire.Time(row["updatedAt"]),
	}
}

func text(value any) string {
	out, _ := value.(string)
	return out
}

func number(value any) int {
	switch n := value.(type) {
	case int:
		return n
	case int32:
		return int(n)
	case int64:
		return int(n)
	default:
		return 0
	}
}
