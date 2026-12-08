// Package tag stores shared tag definitions and owner-authorized associations.
package tag

import (
	"context"
	"errors"
	"maps"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/permissions"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/utilities/slug"
)

const Category = "tag"
const table = "tags"
const associations = "resource_tags"

var ErrForbidden = errors.New("tag: tag administration is forbidden")
var ErrNotFound = errors.New("tag: tag not found")
var ErrAssociationNotFound = errors.New("tag: association not found")
var ErrNameRequired = errors.New("tag: name is required")
var ErrInvalidName = errors.New("tag: invalid name")
var ErrInvalidValues = errors.New("tag: invalid color or description")

type Tag struct {
	ID          string  `json:"id"`
	Name        string  `json:"name"`
	Slug        string  `json:"slug"`
	Color       *string `json:"color"`
	Description *string `json:"description"`
	CreatedAt   string  `json:"createdAt"`
	UpdatedAt   string  `json:"updatedAt"`
}

type Association struct {
	ID           string `json:"id"`
	TagID        string `json:"tagId"`
	ResourceType string `json:"resourceType"`
	ResourceID   string `json:"resourceId"`
	CreatedAt    string `json:"createdAt"`
}

type Resource struct {
	Type string `json:"resourceType"`
	ID   string `json:"resourceId"`
	At   string `json:"taggedAt"`
}

type Tagged struct {
	Tag       Tag        `json:"tag"`
	Resources []Resource `json:"resources"`
}

type Popular struct {
	ID    string  `json:"id"`
	Name  string  `json:"name"`
	Slug  string  `json:"slug"`
	Color *string `json:"color"`
	Count int64   `json:"count"`
}

type OwnerContext = resourcewire.OwnerContext
type OwnerResolver = resourcewire.OwnerResolver

type Config struct {
	Store       database.DataStore
	Database    database.Executor
	Permissions permissions.Provider
	Owners      map[string]OwnerResolver
	Clock       func() time.Time
}

type Service struct {
	store       database.DataStore
	db          database.Executor
	permissions permissions.Provider
	ownersMu    sync.RWMutex
	owners      map[string]OwnerResolver
	clock       func() time.Time
}

// SetOwnerResolver installs the ownership policy for one parent resource type.
func (s *Service) SetOwnerResolver(resourceType string, resolver OwnerResolver) error {
	if !resourcewire.ReferenceSegment(resourceType) || len(resourceType) > 50 || resolver == nil {
		return ErrInvalidValues
	}
	s.ownersMu.Lock()
	defer s.ownersMu.Unlock()
	if s.owners == nil {
		s.owners = make(map[string]OwnerResolver)
	}
	s.owners[resourceType] = resolver
	return nil
}

func (s *Service) GetOwnerResolver(resourceType string) (OwnerResolver, bool) {
	s.ownersMu.RLock()
	defer s.ownersMu.RUnlock()
	resolver, found := s.owners[resourceType]
	return resolver, found
}

func (s *Service) RemoveOwnerResolver(resourceType string) bool {
	s.ownersMu.Lock()
	defer s.ownersMu.Unlock()
	_, existed := s.owners[resourceType]
	delete(s.owners, resourceType)
	return existed
}

func (s *Service) ClearOwnerResolvers() {
	s.ownersMu.Lock()
	defer s.ownersMu.Unlock()
	clear(s.owners)
}

func (s *Service) IsWriteAuthorized(ctx context.Context, owner OwnerContext) bool {
	if !uuid.Valid(owner.ResourceID) || len(owner.ResourceType) > 50 {
		return false
	}
	resolver, _ := s.GetOwnerResolver(owner.ResourceType)
	return resourcewire.Authorized(ctx, resolver, owner)
}

func New(config Config) *Service {
	if config.Clock == nil {
		config.Clock = time.Now
	}
	return &Service{store: config.Store, db: config.Database, permissions: config.Permissions,
		owners: maps.Clone(config.Owners), clock: config.Clock}
}

// Editor is scoped to a verified administrator and exposes taxonomy mutations.
type Editor struct{ service *Service }

func (s *Service) Editor(ctx context.Context, userID string) (*Editor, error) {
	if !permissions.UserAllowed(ctx, s.permissions, userID, "manage", "tag") {
		return nil, ErrForbidden
	}
	return &Editor{service: s}, nil
}

// ResourceEditor is scoped to a verified owner and a specific parent record.
type ResourceEditor struct {
	service *Service
	owner   OwnerContext
}

func (s *Service) ResourceEditor(ctx context.Context, owner OwnerContext) (*ResourceEditor, error) {
	if !s.IsWriteAuthorized(ctx, owner) {
		return nil, ErrNotFound
	}
	return &ResourceEditor{service: s, owner: owner}, nil
}

// Input has explicit optional fields for HTTP create and patch requests.
type Input struct {
	Name        *string
	Color       NullableString
	Description NullableString
}

type NullableString struct {
	Set   bool
	Value *string
}

func (e *Editor) Create(ctx context.Context, input Input) (Tag, error) {
	if e == nil || e.service == nil {
		return Tag{}, ErrForbidden
	}
	if input.Name == nil || strings.TrimSpace(*input.Name) == "" {
		return Tag{}, ErrNameRequired
	}
	name := strings.TrimSpace(*input.Name)
	// Reserve room for the longest uniqueness suffix in the table's column.
	options := slug.Options{MaxLength: 107}
	if utf8.RuneCountInString(name) > 100 || slug.Slugify(name, options) == "" {
		return Tag{}, ErrInvalidName
	}
	input.Name = &name
	values, err := input.values()
	if err != nil {
		return Tag{}, err
	}
	s := e.service
	now := s.clock().UTC()
	values["name"], values["createdAt"], values["updatedAt"] = name, now, now
	for range 12 {
		value, err := slug.UniqueInTable(ctx, s.store, table, "slug", name, "", slug.UniqueOptions{Options: options})
		if err != nil {
			return Tag{}, err
		}
		values["id"], values["slug"] = uuid.New(), value
		result, err := s.store.Create(ctx, table, values)
		var duplicate *database.UniqueViolation
		if err == nil || !errors.As(err, &duplicate) {
			return decode(result.Data), err
		}
	}
	return Tag{}, errors.New("tag: slug could not be reserved")
}

func (e *Editor) Update(ctx context.Context, id string, input Input) (Tag, error) {
	if e == nil || e.service == nil {
		return Tag{}, ErrForbidden
	}
	if !uuid.Valid(id) {
		return Tag{}, ErrNotFound
	}
	values, err := input.values()
	if err != nil {
		return Tag{}, err
	}
	s := e.service
	values["updatedAt"] = s.clock().UTC()
	result, err := s.store.UpdateByID(ctx, table, id, values)
	if err == nil && result.Affected == 0 {
		return Tag{}, ErrNotFound
	}
	return decode(result.Data), err
}

func (input Input) values() (database.Record, error) {
	values := make(database.Record)
	if input.Name != nil {
		if utf8.RuneCountInString(*input.Name) > 100 {
			return nil, ErrInvalidName
		}
		values["name"] = *input.Name
	}
	if input.Color.Set {
		if input.Color.Value != nil && utf8.RuneCountInString(*input.Color.Value) > 7 {
			return nil, ErrInvalidValues
		}
		values["color"] = input.Color.Value
	}
	if input.Description.Set {
		values["description"] = input.Description.Value
	}
	return values, nil
}

func (e *Editor) Delete(ctx context.Context, id string) error {
	if e == nil || e.service == nil {
		return ErrForbidden
	}
	if !uuid.Valid(id) {
		return ErrNotFound
	}
	result, err := e.service.store.DeleteByID(ctx, table, id)
	if err == nil && result.Affected == 0 {
		return ErrNotFound
	}
	return err
}

func (s *Service) Get(ctx context.Context, id string) (Tag, error) {
	if !uuid.Valid(id) {
		return Tag{}, ErrNotFound
	}
	row, err := s.store.FindByID(ctx, table, id)
	if err == nil && row == nil {
		return Tag{}, ErrNotFound
	}
	return decode(row), err
}

func (s *Service) List(ctx context.Context) ([]Tag, error) {
	rows, err := s.store.FindMany(ctx, table, database.FindOptions{Order: []database.Order{{Field: "name"}, {Field: "id"}}})
	if err != nil {
		return nil, err
	}
	result := make([]Tag, 0, len(rows))
	for _, row := range rows {
		result = append(result, decode(row))
	}
	return result, nil
}

func (s *Service) Popular(ctx context.Context, limit int) ([]Popular, error) {
	if limit == 0 {
		limit = 20
	}
	limit = min(100, max(1, limit))
	rows, err := s.db.Query(ctx, `SELECT t."id", t."name", t."slug", t."color", COUNT(rt."id")
		FROM "tags" t LEFT JOIN "resource_tags" rt ON rt."tagId" = t."id"
		GROUP BY t."id", t."name", t."slug", t."color" ORDER BY COUNT(rt."id") DESC, t."name", t."id" LIMIT $1`, limit)
	if err != nil {
		return nil, err
	}
	result := make([]Popular, 0, len(rows.Values))
	for _, row := range rows.Values {
		name, _ := row[1].(string)
		slug, _ := row[2].(string)
		count, _ := row[4].(int64)
		result = append(result, Popular{ID: resourcewire.ID(row[0]), Name: name, Slug: slug, Color: optional(row[3]), Count: count})
	}
	return result, nil
}

func (s *Service) GetBySlug(ctx context.Context, slug, resourceType string) (Tagged, error) {
	row, err := s.store.FindOne(ctx, table, []database.Condition{equal("slug", slug)})
	if err != nil {
		return Tagged{}, err
	}
	if row == nil {
		return Tagged{}, ErrNotFound
	}
	tag := decode(row)
	filters := []database.Condition{equal("tagId", tag.ID)}
	if resourceType != "" {
		filters = append(filters, equal("resourceType", resourceType))
	}
	rows, err := s.store.FindMany(ctx, associations, database.FindOptions{Where: filters,
		Order: []database.Order{{Field: "createdAt", Descending: true}, {Field: "id"}}})
	if err != nil {
		return Tagged{}, err
	}
	result := Tagged{Tag: tag, Resources: make([]Resource, 0, len(rows))}
	for _, row := range rows {
		link := association(row)
		result.Resources = append(result.Resources, Resource{Type: link.ResourceType, ID: link.ResourceID, At: link.CreatedAt})
	}
	return result, nil
}

func (e *ResourceEditor) Attach(ctx context.Context, tagID string) (Association, bool, error) {
	if e == nil || e.service == nil || !e.service.IsWriteAuthorized(ctx, e.owner) {
		return Association{}, false, ErrNotFound
	}
	if _, err := e.service.Get(ctx, tagID); err != nil {
		return Association{}, false, err
	}
	owner := e.owner
	row, created, err := resourcewire.FindOrCreate(ctx, e.service.store, associations, e.key(tagID), database.Record{
		"id": uuid.New(), "tagId": tagID, "resourceType": owner.ResourceType,
		"resourceId": owner.ResourceID, "createdAt": e.service.clock().UTC(),
	})
	return association(row), created, err
}

func (e *ResourceEditor) Detach(ctx context.Context, tagID string) error {
	if e == nil || e.service == nil || !e.service.IsWriteAuthorized(ctx, e.owner) {
		return ErrNotFound
	}
	if !uuid.Valid(tagID) {
		return ErrAssociationNotFound
	}
	result, err := e.service.store.DeleteMany(ctx, associations, e.key(tagID))
	if err == nil && result.Affected == 0 {
		return ErrAssociationNotFound
	}
	return err
}

func (e *ResourceEditor) key(tagID string) []database.Condition {
	return []database.Condition{equal("tagId", tagID), equal("resourceType", e.owner.ResourceType), equal("resourceId", e.owner.ResourceID)}
}

func equal(field, value string) database.Condition {
	return database.Condition{Field: field, Operator: database.Equal, Value: value}
}

func optional(value any) *string {
	if text, ok := value.(string); ok {
		return &text
	}
	return nil
}

func decode(row database.Record) Tag {
	tag := Tag{ID: resourcewire.ID(row["id"]), Color: optional(row["color"]), Description: optional(row["description"]),
		CreatedAt: resourcewire.Time(row["createdAt"]), UpdatedAt: resourcewire.Time(row["updatedAt"])}
	tag.Name, _ = row["name"].(string)
	tag.Slug, _ = row["slug"].(string)
	return tag
}

func association(row database.Record) Association {
	result := Association{ID: resourcewire.ID(row["id"]), TagID: resourcewire.ID(row["tagId"]),
		ResourceID: resourcewire.ID(row["resourceId"]), CreatedAt: resourcewire.Time(row["createdAt"])}
	result.ResourceType, _ = row["resourceType"].(string)
	return result
}
