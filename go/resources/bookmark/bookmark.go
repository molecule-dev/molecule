// Package bookmark stores private, polymorphic resource bookmarks.
package bookmark

import (
	"context"
	"errors"
	"slices"
	"time"
	"unicode/utf16"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const table = "bookmarks"

// Bookmark represents a saved reference and its optional folder.
type Bookmark struct {
	ID           string  `json:"id"`
	UserID       string  `json:"userId"`
	ResourceType string  `json:"resourceType"`
	ResourceID   string  `json:"resourceId"`
	Folder       *string `json:"folder"`
	CreatedAt    string  `json:"createdAt"`
	UpdatedAt    string  `json:"updatedAt"`
}

// Query defines filtering and pagination for a user's bookmarks.
type Query struct {
	ResourceType string
	Folder       string
	Limit        int
	Offset       int
}

// Page is the wire envelope for a bookmark listing.
type Page struct {
	Data   []Bookmark `json:"data"`
	Total  int64      `json:"total"`
	Limit  int        `json:"limit"`
	Offset int        `json:"offset"`
}

// Service stores bookmarks through a provider-neutral data store.
type Service struct {
	store database.DataStore
	clock func() time.Time
}

// New assembles a service with an injected data store and optional clock.
func New(store database.DataStore, clock func() time.Time) *Service {
	if clock == nil {
		clock = time.Now
	}
	return &Service{store: store, clock: clock}
}

// Add preserves the existing record and folder when the same object is bookmarked twice.
func (s *Service) Add(ctx context.Context, userID, kind, id string, folder *string) (Bookmark, error) {
	if userID == "" || !ValidSegment(kind) || !ValidSegment(id) || folder != nil && !ValidSegment(*folder) {
		return Bookmark{}, errors.New("bookmark: invalid reference or folder")
	}
	key := reference(userID, kind, id)
	current, err := s.store.FindOne(ctx, table, key)
	if err != nil {
		return Bookmark{}, err
	}
	if current != nil {
		return decode(current)
	}

	now := s.clock().UTC()
	added, err := s.store.Create(ctx, table, database.Record{
		"id": uuid.New(), "userId": userID, "resourceType": kind, "resourceId": id, "folder": folder,
		"createdAt": now, "updatedAt": now,
	})
	if err != nil {
		var conflict *database.UniqueViolation
		if !errors.As(err, &conflict) {
			return Bookmark{}, err
		}
		current, err = s.store.FindOne(ctx, table, key)
		if err != nil {
			return Bookmark{}, err
		}
		return decode(current)
	}
	return decode(added.Data)
}

// Remove deletes the viewer's bookmark when present.
func (s *Service) Remove(ctx context.Context, userID, kind, id string) error {
	_, err := s.store.DeleteMany(ctx, table, reference(userID, kind, id))
	return err
}

// Has reports membership for the viewer.
func (s *Service) Has(ctx context.Context, userID, kind, id string) (bool, error) {
	row, err := s.store.FindOne(ctx, table, reference(userID, kind, id))
	return row != nil, err
}

// List returns the viewer's newest bookmarks and the matching total.
func (s *Service) List(ctx context.Context, userID string, query Query) (Page, error) {
	if query.Limit <= 0 {
		query.Limit = 20
	}
	where := []database.Condition{equal("userId", userID)}
	if query.ResourceType != "" {
		where = append(where, equal("resourceType", query.ResourceType))
	}
	if query.Folder != "" {
		where = append(where, equal("folder", query.Folder))
	}
	items, err := s.store.FindMany(ctx, table, database.FindOptions{
		Where: where, Order: []database.Order{{Field: "createdAt", Descending: true}, {Field: "id"}},
		Limit: &query.Limit, Offset: query.Offset,
	})
	if err != nil {
		return Page{}, err
	}
	list := make([]Bookmark, len(items))
	for i, item := range items {
		list[i], err = decode(item)
		if err != nil {
			return Page{}, err
		}
	}
	count, err := s.store.Count(ctx, table, where)
	return Page{Data: list, Total: count, Limit: query.Limit, Offset: query.Offset}, err
}

// Folders returns the distinct named folders for the viewer.
func (s *Service) Folders(ctx context.Context, userID string) ([]string, error) {
	rows, err := s.store.FindMany(ctx, table, database.FindOptions{
		Where: []database.Condition{equal("userId", userID)}, Select: []string{"folder"},
	})
	if err != nil {
		return nil, err
	}
	folders := make([]string, 0)
	for _, row := range rows {
		if folder, _ := row["folder"].(string); folder != "" {
			folders = append(folders, folder)
		}
	}
	slices.Sort(folders)
	return slices.Compact(folders), nil
}

// ValidSegment checks a bookmark string using the TypeScript UTF-16 limit.
func ValidSegment(value string) bool { return value != "" && len(utf16.Encode([]rune(value))) <= 255 }

func equal(field, value string) database.Condition {
	return database.Condition{Field: field, Operator: database.Equal, Value: value}
}

func reference(userID, kind, id string) []database.Condition {
	return []database.Condition{equal("userId", userID), equal("resourceType", kind), equal("resourceId", id)}
}

func decode(row database.Record) (Bookmark, error) {
	if row == nil {
		return Bookmark{}, errors.New("bookmark: storage returned no record")
	}
	id, userID := wireID(row["id"]), wireID(row["userId"])
	if id == "" || userID == "" {
		return Bookmark{}, errors.New("bookmark: storage returned invalid record identifiers")
	}
	result := Bookmark{ID: id, UserID: userID, CreatedAt: wireTime(row["createdAt"]), UpdatedAt: wireTime(row["updatedAt"])}
	result.ResourceType, _ = row["resourceType"].(string)
	result.ResourceID, _ = row["resourceId"].(string)
	if folder, ok := row["folder"].(string); ok {
		result.Folder = &folder
	}
	return result, nil
}

func wireID(value any) string {
	switch id := value.(type) {
	case [16]byte:
		return uuid.Format(id)
	case string:
		return id
	default:
		return ""
	}
}

func wireTime(value any) string {
	switch date := value.(type) {
	case time.Time:
		return date.UTC().Format("2006-01-02T15:04:05.000Z")
	case string:
		if parsed, err := time.Parse(time.RFC3339Nano, date); err == nil {
			return parsed.UTC().Format("2006-01-02T15:04:05.000Z")
		}
		return date
	default:
		return ""
	}
}
