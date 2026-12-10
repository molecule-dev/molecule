package comment

import (
	"context"
	"errors"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/infrastructure/resource"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/resources/user"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

const table = "comments"

type Service struct {
	store   database.TransactionalDataStore
	access  resource.Access
	authors bool
	clock   func() time.Time
}

func New(store database.TransactionalDataStore, access resource.Access, authors bool, clock func() time.Time) *Service {
	if clock == nil {
		clock = time.Now
	}
	return &Service{store: store, access: access, authors: authors, clock: clock}
}

func (s *Service) Create(ctx context.Context, parent resource.AccessRequest, input Create) (Comment, error) {
	body := strings.TrimFunc(input.Body, validation.JavaScriptWhitespace)
	if body == "" || len(utf16.Encode([]rune(body))) > 10_000 || input.ParentID != nil && !uuid.Valid(*input.ParentID) {
		return Comment{}, ErrInput
	}
	if parent.ViewerID != "" && !uuid.Valid(parent.ViewerID) {
		return Comment{}, ErrUnauthorized
	}
	var author, user *string
	if input.AuthorName != nil {
		name := strings.TrimFunc(*input.AuthorName, validation.JavaScriptWhitespace)
		if name == "" || len(utf16.Encode([]rune(name))) > 120 {
			return Comment{}, ErrInput
		}
		author = &name
	}
	if parent.ViewerID != "" {
		user, author = &parent.ViewerID, nil
	} else if author == nil {
		return Comment{}, ErrInput
	}
	parent.Action = resource.Create
	for range 3 {
		var entry Comment
		err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
			if user != nil {
				locked, err := resourcewire.LockOwner(ctx, tx, parent.ViewerID)
				if err != nil {
					return err
				}
				if !locked {
					return ErrUnauthorized
				}
			}
			scope, allowed := s.access.Authorize(ctx, tx, parent)
			if !allowed {
				return ErrNotFound
			}
			if input.ParentID != nil {
				exists, err := tx.UpdateMany(ctx, table, append(parentScope(scope), equal("id", *input.ParentID)), database.Record{"id": *input.ParentID})
				if err != nil {
					return err
				}
				if exists.Affected != 1 {
					return ErrNotFound
				}
			}
			id, now := uuid.New(), s.clock().UTC()
			row, err := tx.Create(ctx, table, database.Record{"id": id, "resourceType": scope.ResourceType, "resourceId": scope.ResourceID,
				"userId": user, "authorName": author, "parentId": input.ParentID, "body": body, "createdAt": now, "updatedAt": now})
			if err != nil {
				return err
			}
			number, err := allocate(ctx, tx, id)
			if err != nil {
				return err
			}
			entry = fromRecord(row.Data)
			entry.Number = &number
			return s.hydrateAuthors(ctx, tx, []*Comment{&entry})
		})
		var unique *database.UniqueViolation
		if !errors.As(err, &unique) {
			return entry, err
		}
	}
	return Comment{}, errors.New("comment: concurrent numbering remained unresolved")
}

func (s *Service) Read(ctx context.Context, viewer, id string) (Comment, error) {
	var result Comment
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		entry, err := s.read(ctx, tx, viewer, id)
		if err != nil {
			return err
		}
		result = entry
		return s.hydrateAuthors(ctx, tx, []*Comment{&result})
	})
	return result, err
}

func (s *Service) read(ctx context.Context, tx database.DataStore, viewer, id string) (Comment, error) {
	entry, err := lookup(ctx, tx, id)
	if err != nil {
		return Comment{}, err
	}
	if !s.access.AllowsStored(ctx, tx, entry.parent(viewer, resource.Read)) {
		return Comment{}, ErrNotFound
	}
	return entry, nil
}

func (s *Service) Update(ctx context.Context, viewer, id, body string) (Comment, error) {
	if !uuid.Valid(viewer) {
		return Comment{}, ErrUnauthorized
	}
	if !uuid.Valid(id) {
		return Comment{}, ErrNotFound
	}
	if body = strings.TrimFunc(body, validation.JavaScriptWhitespace); body == "" || len(utf16.Encode([]rune(body))) > 10_000 {
		return Comment{}, ErrInput
	}
	var result Comment
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		lock, err := tx.UpdateMany(ctx, table, []database.Condition{equal("id", id), equal("userId", viewer)}, database.Record{"id": id})
		if err != nil {
			return err
		}
		if lock.Affected != 1 {
			return ErrNotFound
		}
		previous, err := s.read(ctx, tx, viewer, id)
		if err != nil {
			return err
		}
		now := s.clock().UTC()
		changed := now
		if latest, err := time.Parse(time.RFC3339Nano, previous.UpdatedAt); err == nil && now.Before(latest.Add(time.Millisecond)) {
			changed = latest.Add(time.Millisecond)
		}
		updated, err := tx.UpdateByID(ctx, table, id, database.Record{"body": body, "editedAt": now, "updatedAt": changed})
		if err != nil {
			return err
		}
		result = fromRecord(updated.Data)
		return s.hydrateAuthors(ctx, tx, []*Comment{&result})
	})
	return result, err
}

func (s *Service) Delete(ctx context.Context, viewer, id string) error {
	if !uuid.Valid(viewer) {
		return ErrUnauthorized
	}
	return s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		entry, err := lookup(ctx, tx, id)
		if err != nil {
			return err
		}
		if (entry.UserID == nil || *entry.UserID != viewer) && !s.access.AllowsStored(ctx, tx, entry.parent(viewer, resource.Moderate)) {
			return ErrNotFound
		}
		out, err := tx.DeleteMany(ctx, table, []database.Condition{equal("id", id)})
		if err == nil && out.Affected != 1 {
			return ErrNotFound
		}
		return err
	})
}

func (s *Service) List(ctx context.Context, parent resource.AccessRequest, limit, offset int) (Page, error) {
	return s.ListPage(ctx, parent, Pagination{Limit: limit, Offset: offset})
}

// ListPage returns top-level comments. The default order is newest first.
func (s *Service) ListPage(ctx context.Context, parent resource.AccessRequest, options Pagination) (Page, error) {
	parent.Action = resource.Read
	var result Page
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		scope, allowed := s.access.Authorize(ctx, tx, parent)
		if !allowed {
			return ErrNotFound
		}
		var err error
		result, err = s.page(ctx, tx, append(parentScope(scope), database.Condition{Field: "parentId", Operator: database.IsNull}),
			options.Limit, options.Offset, options.Order != Oldest)
		return err
	})
	return result, err
}

func (s *Service) Replies(ctx context.Context, viewer, id string, limit, offset int) (Page, error) {
	return s.RepliesPage(ctx, viewer, id, Pagination{Limit: limit, Offset: offset})
}

// RepliesPage returns direct replies. The default order is oldest first.
func (s *Service) RepliesPage(ctx context.Context, viewer, id string, options Pagination) (Page, error) {
	var result Page
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		parent, err := s.read(ctx, tx, viewer, id)
		if err != nil {
			return err
		}
		where := append(parentScope(parent.parent(viewer, resource.Read)), equal("parentId", id))
		result, err = s.page(ctx, tx, where, options.Limit, options.Offset, options.Order == Newest)
		return err
	})
	return result, err
}

func (s *Service) Count(ctx context.Context, parent resource.AccessRequest) (int64, error) {
	parent.Action = resource.Read
	var value int64
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		scope, allowed := s.access.Authorize(ctx, tx, parent)
		if !allowed {
			return ErrNotFound
		}
		var err error
		value, err = tx.Count(ctx, table, parentScope(scope))
		return err
	})
	return value, err
}

func (s *Service) page(ctx context.Context, tx database.DataStore, where []database.Condition, limit, offset int, newest bool) (Page, error) {
	if limit == 0 {
		limit = 20
	}
	limit, offset = min(500, max(1, limit)), max(0, offset)
	rows, err := tx.FindMany(ctx, table, database.FindOptions{Where: where, Limit: &limit, Offset: offset,
		Order: []database.Order{{Field: "createdAt", Descending: newest, Chronological: true}, {Field: "id", Descending: newest}}})
	if err != nil {
		return Page{}, err
	}
	total, err := tx.Count(ctx, table, where)
	if err != nil {
		return Page{}, err
	}
	result := Page{Data: make([]Comment, len(rows)), Total: total, Limit: limit, Offset: offset}
	if len(rows) == 0 {
		return result, nil
	}
	comments, ids := make([]*Comment, len(rows)), make([]string, len(rows))
	for index, row := range rows {
		result.Data[index] = fromRecord(row)
		comments[index], ids[index] = &result.Data[index], result.Data[index].ID
	}
	numbers, err := readNumbers(ctx, tx, ids)
	if err != nil {
		return Page{}, err
	}
	for _, comment := range comments {
		if number := numbers[comment.ID]; number > 0 {
			comment.Number = &number
		}
	}
	return result, s.hydrateAuthors(ctx, tx, comments)
}

func (s *Service) hydrateAuthors(ctx context.Context, tx database.DataStore, comments []*Comment) error {
	if !s.authors {
		return nil
	}
	byUser := make(map[string][]*Comment)
	ids := make([]string, 0, len(comments))
	for _, comment := range comments {
		if comment.UserID != nil {
			user := *comment.UserID
			if _, present := byUser[user]; !present {
				ids = append(ids, user)
			}
			byUser[user] = append(byUser[user], comment)
		}
	}
	if len(ids) == 0 {
		return nil
	}
	profiles, err := user.GetPublicProfiles(ctx, tx, ids, "")
	if err != nil {
		return err
	}
	for id, author := range profiles {
		for _, comment := range byUser[id] {
			comment.Author = author
		}
	}
	return nil
}

func lookup(ctx context.Context, tx database.DataStore, id string) (Comment, error) {
	if !uuid.Valid(id) {
		return Comment{}, ErrNotFound
	}
	row, err := tx.FindByID(ctx, table, id)
	if err != nil {
		return Comment{}, err
	}
	if row == nil {
		return Comment{}, ErrNotFound
	}
	return fromRecord(row), nil
}

func (c Comment) parent(viewer string, action resource.Action) resource.AccessRequest {
	return resource.AccessRequest{ResourceType: c.ResourceType, ResourceID: c.ResourceID, ViewerID: viewer, Action: action}
}

func fromRecord(row database.Record) Comment {
	return Comment{ID: resourcewire.ID(row["id"]), ResourceType: text(row["resourceType"]), ResourceID: text(row["resourceId"]),
		UserID: resourcewire.OptionalID(row["userId"]), ParentID: resourcewire.OptionalID(row["parentId"]), AuthorName: resourcewire.OptionalString(row["authorName"]),
		Body: text(row["body"]), EditedAt: resourcewire.OptionalTime(row["editedAt"]), CreatedAt: resourcewire.Time(row["createdAt"]), UpdatedAt: resourcewire.Time(row["updatedAt"])}
}

func parentScope(parent resource.AccessRequest) []database.Condition {
	return []database.Condition{equal("resourceType", parent.ResourceType), equal("resourceId", parent.ResourceID)}
}

func equal(field string, value any) database.Condition {
	return database.Condition{Field: field, Operator: database.Equal, Value: value}
}

func text(value any) string { str, _ := value.(string); return str }
