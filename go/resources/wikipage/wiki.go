// Package wikipage maintains an authenticated, space-scoped hierarchy of pages.
package wikipage

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/search"
	"github.com/molecule-dev/molecule/go/internal/attribute"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const (
	Category = "wiki-page"
	pages    = "wiki_pages"
	spaces   = "wiki_spaces"
)

var (
	ErrInput  = errors.New("wiki page: invalid input")
	ErrSpace  = errors.New("wiki page: space not found")
	ErrPage   = errors.New("wiki page: page not found")
	ErrSlug   = errors.New("wiki page: slug already exists")
	validSlug = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$`)
)

type Page struct {
	ID          string  `json:"id"`
	SpaceID     string  `json:"space_id"`
	ParentID    *string `json:"parent_id"`
	Slug        string  `json:"slug"`
	Title       string  `json:"title"`
	Body        string  `json:"body"`
	Position    int     `json:"position"`
	IsPublished bool    `json:"is_published"`
	CreatedAt   string  `json:"created_at"`
	UpdatedAt   string  `json:"updated_at"`
}

type Space struct {
	ID         string `json:"id"`
	OwnerID    string `json:"owner_id"`
	IsPublic   bool   `json:"is_public"`
	Visibility string `json:"visibility,omitempty"`
}

type Breadcrumb struct {
	ID    string `json:"id"`
	Slug  string `json:"slug"`
	Title string `json:"title"`
}

// Parent distinguishes an omitted parent from an explicit null parent.
type Parent struct {
	Set bool
	ID  *string
}

func (p *Parent) UnmarshalJSON(value []byte) error {
	p.Set = true
	return json.Unmarshal(value, &p.ID)
}

type Create struct {
	SpaceID     string  `json:"space_id"`
	ParentID    *string `json:"parent_id"`
	Slug        *string `json:"slug"`
	Title       string  `json:"title"`
	Body        string  `json:"body"`
	Position    int     `json:"position"`
	IsPublished bool    `json:"is_published"`
}

type Update struct {
	Parent      Parent  `json:"parent_id"`
	Slug        *string `json:"slug"`
	Title       *string `json:"title"`
	Body        *string `json:"body"`
	Position    *int    `json:"position"`
	IsPublished *bool   `json:"is_published"`
}

type Query struct {
	Parent      Parent
	IsPublished *bool
}

// Indexer is a trusted search provider that can receive private wiki text.
type Indexer interface {
	Index(context.Context, string, search.Document) error
	Delete(context.Context, string, string) error
}

type Service struct {
	store   database.TransactionalDataStore
	indexer Indexer
	clock   func() time.Time
}

func New(store database.TransactionalDataStore, indexer Indexer, clock func() time.Time) (*Service, error) {
	if store == nil {
		return nil, errors.New("wiki page: transactional storage is required")
	}
	if clock == nil {
		clock = time.Now
	}
	return &Service{store, indexer, clock}, nil
}

// CreateSpace seeds a space for an app-owned space management workflow.
// Page routes use this ownership record for every access decision.
func (s *Service) CreateSpace(ctx context.Context, owner, name, key string, public bool) (string, error) {
	if !uuid.Valid(owner) || !validTitle(name) || !ValidSlug(key) {
		return "", ErrInput
	}
	id := uuid.New()
	now := s.clock().UTC().Truncate(time.Millisecond)
	visibility := "private"
	if public {
		visibility = "public"
	}
	_, err := s.store.Create(ctx, spaces, database.Record{"id": id, "owner_id": owner, "name": name, "slug": key,
		"is_public": public, "visibility": visibility, "created_at": now, "updated_at": now})
	if err != nil {
		return "", normalizeWrite(err)
	}
	return id, nil
}

// AccessibleSpace returns the space only when the authenticated viewer may read it.
func (s *Service) AccessibleSpace(ctx context.Context, viewer, id string) (Space, error) {
	if !uuid.Valid(viewer) || !uuid.Valid(id) {
		return Space{}, ErrSpace
	}
	row, err := s.store.FindByID(ctx, spaces, id)
	if err != nil {
		return Space{}, err
	}
	space := Space{ID: resourcewire.ID(row["id"]), OwnerID: resourcewire.ID(row["owner_id"]),
		IsPublic: resourcewire.Bool(row["is_public"]), Visibility: resourcewire.ID(row["visibility"])}
	if row == nil || space.OwnerID != viewer && !space.IsPublic {
		return Space{}, ErrSpace
	}
	return space, nil
}

func (s *Service) List(ctx context.Context, viewer, spaceID string, query Query) ([]Page, error) {
	if !uuid.Valid(spaceID) || !parentValid(query.Parent.ID) {
		return nil, ErrInput
	}
	if _, err := s.AccessibleSpace(ctx, viewer, spaceID); err != nil {
		return nil, err
	}
	where := []database.Condition{equal("space_id", spaceID)}
	if query.Parent.Set {
		if query.Parent.ID == nil {
			where = append(where, database.Condition{Field: "parent_id", Operator: database.IsNull})
		} else {
			where = append(where, equal("parent_id", *query.Parent.ID))
		}
	}
	if query.IsPublished != nil {
		where = append(where, equal("is_published", *query.IsPublished))
	}
	rows, err := s.store.FindMany(ctx, pages, database.FindOptions{Where: where, Order: []database.Order{
		{Field: "position"}, {Field: "created_at", Chronological: true}, {Field: "id"},
	}})
	if err != nil {
		return nil, err
	}
	result := make([]Page, 0, len(rows))
	for _, row := range rows {
		result = append(result, pageFromRow(row))
	}
	return result, nil
}

func (s *Service) BySlug(ctx context.Context, viewer, spaceID, key string) (Page, error) {
	if _, err := s.AccessibleSpace(ctx, viewer, spaceID); err != nil {
		return Page{}, err
	}
	row, err := s.store.FindOne(ctx, pages, []database.Condition{equal("space_id", spaceID), equal("slug", key)})
	if err != nil {
		return Page{}, err
	}
	if row == nil {
		return Page{}, ErrPage
	}
	return pageFromRow(row), nil
}

func (s *Service) Get(ctx context.Context, viewer, id string) (Page, error) {
	page, err := findPage(ctx, s.store, id)
	if err != nil {
		return Page{}, err
	}
	if _, err := s.AccessibleSpace(ctx, viewer, page.SpaceID); err != nil {
		return Page{}, hideSpace(err)
	}
	return page, nil
}

func (s *Service) Breadcrumbs(ctx context.Context, viewer, id string, limit int) ([]Breadcrumb, error) {
	current, err := s.Get(ctx, viewer, id)
	if err != nil {
		return nil, err
	}
	if limit == 0 {
		limit = 10
	}
	if limit < 0 {
		return nil, ErrInput
	}
	spaceID := current.SpaceID
	var trail []Breadcrumb
	seen := make(map[string]bool)
	for current.SpaceID == spaceID && !seen[current.ID] && len(trail) < limit {
		seen[current.ID] = true
		trail = append(trail, Breadcrumb{current.ID, current.Slug, current.Title})
		if current.ParentID == nil || len(trail) == limit {
			break
		}
		current, err = findPage(ctx, s.store, *current.ParentID)
		if errors.Is(err, ErrPage) {
			break
		}
		if err != nil {
			return nil, err
		}
	}
	for left, right := 0, len(trail)-1; left < right; left, right = left+1, right-1 {
		trail[left], trail[right] = trail[right], trail[left]
	}
	return trail, nil
}

func (s *Service) Create(ctx context.Context, viewer string, input Create) (Page, error) {
	if !validTitle(input.Title) || !validBody(input.Body) || !validPosition(input.Position) || !uuid.Valid(input.SpaceID) || !parentValid(input.ParentID) {
		return Page{}, ErrInput
	}
	key := Slugify(input.Title)
	if input.Slug != nil {
		key = *input.Slug
	}
	if !ValidSlug(key) {
		return Page{}, ErrInput
	}
	var page Page
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		if err := lockOwnedSpace(ctx, tx, viewer, input.SpaceID); err != nil {
			return err
		}
		if err := validateParent(ctx, tx, input.SpaceID, "", input.ParentID); err != nil {
			return err
		}
		when := s.clock().UTC().Truncate(time.Millisecond)
		inserted, err := tx.Create(ctx, pages, database.Record{"id": uuid.New(), "space_id": input.SpaceID, "parent_id": parentValue(input.ParentID),
			"slug": key, "title": input.Title, "body": input.Body, "position": input.Position,
			"is_published": input.IsPublished, "created_at": when, "updated_at": when})
		if err == nil {
			page = pageFromRow(inserted.Data)
		}
		return err
	})
	if err != nil {
		return Page{}, normalizeWrite(err)
	}
	s.index(ctx, page)
	return page, nil
}

func (s *Service) Update(ctx context.Context, viewer, id string, input Update) (Page, error) {
	patch, err := updatePatch(input)
	if err != nil {
		return Page{}, err
	}
	initial, err := findPage(ctx, s.store, id)
	if err != nil {
		return Page{}, err
	}
	var page Page
	err = s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		if err := lockOwnedSpace(ctx, tx, viewer, initial.SpaceID); err != nil {
			return hideSpace(err)
		}
		current, err := findPage(ctx, tx, id)
		if err != nil {
			return err
		}
		if current.SpaceID != initial.SpaceID {
			return ErrPage
		}
		if input.Parent.Set {
			if err := validateParent(ctx, tx, initial.SpaceID, id, input.Parent.ID); err != nil {
				return err
			}
		}
		if len(patch) == 0 {
			page = current
			return nil
		}
		patch["updated_at"] = s.clock().UTC().Truncate(time.Millisecond)
		updated, err := tx.UpdateByID(ctx, pages, id, patch)
		if err == nil {
			page = pageFromRow(updated.Data)
		}
		return err
	})
	if err != nil {
		return Page{}, normalizeWrite(err)
	}
	s.index(ctx, page)
	return page, nil
}

func (s *Service) Delete(ctx context.Context, viewer, id string) error {
	initial, err := findPage(ctx, s.store, id)
	if err != nil {
		return err
	}
	var deleted []string
	err = s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		if err := lockOwnedSpace(ctx, tx, viewer, initial.SpaceID); err != nil {
			return hideSpace(err)
		}
		current, err := findPage(ctx, tx, id)
		if err != nil {
			return err
		}
		if current.SpaceID != initial.SpaceID {
			return ErrPage
		}
		deleted, err = deleteTree(ctx, tx, current)
		return err
	})
	if err == nil && s.indexer != nil {
		for _, id := range deleted {
			updateSearchIndex(ctx, func() error { return s.indexer.Delete(ctx, pages, id) })
		}
	}
	return err
}

func (s *Service) Count(ctx context.Context, viewer, spaceID string) (int64, error) {
	if _, err := s.AccessibleSpace(ctx, viewer, spaceID); err != nil {
		return 0, err
	}
	return s.store.Count(ctx, pages, []database.Condition{equal("space_id", spaceID)})
}

func (s *Service) index(ctx context.Context, page Page) {
	if s.indexer != nil {
		updateSearchIndex(ctx, func() error {
			return s.indexer.Index(ctx, pages, search.Document{ID: page.ID, Fields: map[string]any{
				"title": page.Title, "body": page.Body, "space_id": page.SpaceID, "slug": page.Slug, "is_published": page.IsPublished,
			}})
		})
	}
}

func updateSearchIndex(ctx context.Context, update func() error) {
	if ctx.Err() != nil {
		return
	}
	defer func() { _ = recover() }()
	_ = update()
}

func findPage(ctx context.Context, store database.DataStore, id string) (Page, error) {
	if !uuid.Valid(id) {
		return Page{}, ErrPage
	}
	row, err := store.FindByID(ctx, pages, id)
	if err != nil {
		return Page{}, err
	}
	if row == nil {
		return Page{}, ErrPage
	}
	return pageFromRow(row), nil
}

func pageFromRow(row database.Record) Page {
	position, _ := attribute.Number(row["position"])
	return Page{ID: resourcewire.ID(row["id"]), SpaceID: resourcewire.ID(row["space_id"]), ParentID: resourcewire.OptionalID(row["parent_id"]),
		Slug: resourcewire.ID(row["slug"]), Title: resourcewire.ID(row["title"]), Body: resourcewire.ID(row["body"]), Position: int(position),
		IsPublished: resourcewire.Bool(row["is_published"]), CreatedAt: resourcewire.Time(row["created_at"]), UpdatedAt: resourcewire.Time(row["updated_at"])}
}

func lockOwnedSpace(ctx context.Context, tx database.DataStore, viewer, spaceID string) error {
	if !uuid.Valid(viewer) {
		return ErrSpace
	}
	result, err := tx.UpdateMany(ctx, spaces, []database.Condition{equal("id", spaceID), equal("owner_id", viewer)}, database.Record{"id": spaceID})
	if err != nil {
		return err
	}
	if result.Affected != 1 {
		return ErrSpace
	}
	return nil
}

func hideSpace(err error) error {
	if errors.Is(err, ErrSpace) {
		return ErrPage
	}
	return err
}

func validateParent(ctx context.Context, tx database.DataStore, spaceID, id string, parent *string) error {
	seen := map[string]bool{id: true}
	for parent != nil {
		if seen[*parent] {
			return ErrInput
		}
		seen[*parent] = true
		page, err := findPage(ctx, tx, *parent)
		if errors.Is(err, ErrPage) || err == nil && page.SpaceID != spaceID {
			return ErrInput
		}
		if err != nil {
			return err
		}
		parent = page.ParentID
	}
	return nil
}

func deleteTree(ctx context.Context, tx database.DataStore, top Page) ([]string, error) {
	pending := []string{top.ID}
	seen := make(map[string]bool)
	var ordered []string
	for len(pending) > 0 {
		id := pending[len(pending)-1]
		pending = pending[:len(pending)-1]
		if seen[id] {
			continue
		}
		seen[id] = true
		ordered = append(ordered, id)
		parent := equal("parent_id", id)
		if _, err := tx.UpdateMany(ctx, pages, []database.Condition{
			parent, {Field: "space_id", Operator: database.NotEqual, Value: top.SpaceID},
		}, database.Record{"parent_id": nil}); err != nil {
			return nil, err
		}
		rows, err := tx.FindMany(ctx, pages, database.FindOptions{Where: []database.Condition{parent, equal("space_id", top.SpaceID)}, Select: []string{"id"}})
		if err != nil {
			return nil, err
		}
		for _, row := range rows {
			pending = append(pending, resourcewire.ID(row["id"]))
		}
	}
	for i := len(ordered) - 1; i >= 0; i-- {
		if _, err := tx.DeleteByID(ctx, pages, ordered[i]); err != nil {
			return nil, err
		}
	}
	return ordered, nil
}

func updatePatch(input Update) (database.Record, error) {
	patch := make(database.Record)
	if input.Parent.Set {
		if !parentValid(input.Parent.ID) {
			return nil, ErrInput
		}
		patch["parent_id"] = parentValue(input.Parent.ID)
	}
	if input.Slug != nil {
		if !ValidSlug(*input.Slug) {
			return nil, ErrInput
		}
		patch["slug"] = *input.Slug
	}
	if input.Title != nil {
		if !validTitle(*input.Title) {
			return nil, ErrInput
		}
		patch["title"] = *input.Title
	}
	if input.Body != nil {
		if !validBody(*input.Body) {
			return nil, ErrInput
		}
		patch["body"] = *input.Body
	}
	if input.Position != nil {
		if !validPosition(*input.Position) {
			return nil, ErrInput
		}
		patch["position"] = *input.Position
	}
	if input.IsPublished != nil {
		patch["is_published"] = *input.IsPublished
	}
	return patch, nil
}

func normalizeWrite(err error) error {
	var unique *database.UniqueViolation
	if errors.As(err, &unique) {
		return ErrSlug
	}
	return err
}

func parentValid(parent *string) bool { return parent == nil || uuid.Valid(*parent) }

func parentValue(parent *string) any {
	if parent == nil {
		return nil
	}
	return *parent
}

func validTitle(title string) bool { return title != "" && withinText(title, 255) }
func validBody(body string) bool   { return withinText(body, 500_000) }
func validPosition(position int) bool {
	return position >= math.MinInt32 && position <= math.MaxInt32
}

func withinText(value string, limit int) bool {
	return !strings.ContainsRune(value, 0) && utf8.RuneCountInString(value) <= limit
}

func equal(field string, value any) database.Condition {
	return database.Condition{Field: field, Operator: database.Equal, Value: value}
}
