package template

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"math"
	"slices"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const table = "resource-templates"

var columns = []string{"id", "resourceType", "slug", "name", "description", "snapshot", "variables", "tags", "version", "isPublic", "createdBy", "createdAt", "updatedAt"}
var byCreation = []database.Order{{Field: "createdAt", Descending: true, Chronological: true}, {Field: "id"}}

type Service struct {
	store database.TransactionalDataStore
	clock func() time.Time
}

func New(store database.TransactionalDataStore, clock func() time.Time) (*Service, error) {
	if store == nil {
		return nil, errors.New("template: transactional store required")
	}
	if clock == nil {
		clock = time.Now
	}
	return &Service{store, clock}, nil
}

func CanEdit(t Template, viewer string) bool {
	return viewer != "" && t.CreatedBy != nil && *t.CreatedBy == viewer
}
func CanView(t Template, viewer string) bool { return t.Public || CanEdit(t, viewer) }

func eq(field string, value any) database.Condition {
	return database.Condition{Field: field, Operator: database.Equal, Value: value}
}

func asString(row database.Record, field string) string {
	value, _ := row[field].(string)
	return value
}

func fromRow(row database.Record) (Template, error) {
	snapshot, err := resourcewire.RawJSON(row["snapshot"])
	if err != nil {
		return Template{}, err
	}
	variables, err := resourcewire.DecodeJSON[[]Variable](row["variables"])
	if err != nil {
		return Template{}, err
	}
	tags, err := resourcewire.DecodeJSON[[]string](row["tags"])
	if err != nil {
		return Template{}, err
	}
	if tags == nil {
		tags = []string{}
	}
	if variables == nil {
		variables = []Variable{}
	}
	var version int64
	switch value := row["version"].(type) {
	case int64:
		version = value
	case int32:
		version = int64(value)
	case int:
		version = int64(value)
	}
	if version < 1 {
		return Template{}, errors.New("template: invalid stored version")
	}
	return Template{ID: resourcewire.ID(row["id"]), ResourceType: asString(row, "resourceType"), Slug: asString(row, "slug"), Name: asString(row, "name"),
		Description: resourcewire.OptionalString(row["description"]), Snapshot: snapshot, Variables: variables, Tags: tags,
		Version: version, Public: resourcewire.Bool(row["isPublic"]), CreatedBy: resourcewire.OptionalID(row["createdBy"]),
		CreatedAt: resourcewire.Time(row["createdAt"]), UpdatedAt: resourcewire.Time(row["updatedAt"])}, nil
}

func selectRows(ctx context.Context, store database.DataStore, conditions []database.Condition, limit, offset int) ([]Template, error) {
	rows, err := store.FindMany(ctx, table, database.FindOptions{Where: conditions, Select: columns, AsText: []string{"snapshot", "variables", "tags"},
		Order: byCreation, Limit: &limit, Offset: offset})
	if err != nil {
		return nil, err
	}
	result := make([]Template, 0, len(rows))
	for _, row := range rows {
		value, err := fromRow(row)
		if err != nil {
			return nil, err
		}
		result = append(result, value)
	}
	return result, nil
}

func read(ctx context.Context, store database.DataStore, conditions []database.Condition) (Template, error) {
	rows, err := selectRows(ctx, store, conditions, 1, 0)
	if err != nil {
		return Template{}, err
	}
	if len(rows) == 0 {
		return Template{}, ErrNotFound
	}
	return rows[0], nil
}

func readID(ctx context.Context, store database.DataStore, id string) (Template, error) {
	if !uuid.Valid(id) {
		return Template{}, ErrNotFound
	}
	return read(ctx, store, []database.Condition{eq("id", id)})
}

func (s *Service) Read(ctx context.Context, viewer, id string) (Template, error) {
	item, err := readID(ctx, s.store, id)
	if err == nil && !CanView(item, viewer) {
		return Template{}, ErrNotFound
	}
	return item, err
}

func (s *Service) ReadBySlug(ctx context.Context, viewer, resourceType, slug string) (Template, error) {
	if !validString(resourceType, 1, 255) || !validString(slug, 1, 255) || !slugPattern.MatchString(slug) {
		return Template{}, ErrNotFound
	}
	item, err := read(ctx, s.store, []database.Condition{eq("resourceType", resourceType), eq("slug", slug)})
	if err == nil && !CanView(item, viewer) {
		return Template{}, ErrNotFound
	}
	return item, err
}

func (s *Service) Create(ctx context.Context, creator string, input CreateInput) (Template, error) {
	if !uuid.Valid(creator) {
		return Template{}, ErrForbidden
	}
	if !validString(input.ResourceType, 1, 255) {
		return Template{}, &InvalidInput{"resourceType"}
	}
	if !validString(input.Slug, 1, 255) || !slugPattern.MatchString(input.Slug) {
		return Template{}, &InvalidInput{"slug"}
	}
	if !validString(input.Name, 1, 255) {
		return Template{}, &InvalidInput{"name"}
	}
	if !json.Valid(input.Snapshot) {
		return Template{}, &InvalidInput{"snapshot"}
	}
	if err := validateFields(input.Description, input.Variables, input.Tags); err != nil {
		return Template{}, err
	}
	variables, tags, err := encodeCollections(input.Variables, input.Tags)
	if err != nil {
		return Template{}, err
	}
	id, now := uuid.New(), s.clock().UTC()
	values := database.Record{"id": id, "resourceType": input.ResourceType, "slug": input.Slug, "name": input.Name,
		"description": input.Description, "snapshot": string(input.Snapshot), "variables": variables, "tags": tags, "version": 1,
		"isPublic": input.Public, "createdBy": creator, "createdAt": now, "updatedAt": now}
	var result Template
	err = s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		if _, err := tx.Create(ctx, table, values); err != nil {
			return err
		}
		var err error
		result, err = readID(ctx, tx, id)
		return err
	})
	var conflict *database.UniqueViolation
	if errors.As(err, &conflict) {
		return Template{}, ErrConflict
	}
	if err != nil {
		return Template{}, err
	}
	return result, nil
}

func encodeCollections(variables []Variable, tags []string) (string, string, error) {
	if variables == nil {
		variables = []Variable{}
	}
	if tags == nil {
		tags = []string{}
	}
	first, err := json.Marshal(variables)
	if err != nil {
		return "", "", err
	}
	second, err := json.Marshal(tags)
	return string(first), string(second), err
}

type listEntry struct {
	id, createdAt string
	position      int
}

func listEntries(ctx context.Context, store database.DataStore, where []database.Condition, tags []string, entries map[string]listEntry, fetchLimit int) error {
	const batchSize = 250
	for start := 0; start < fetchLimit; {
		limit := min(batchSize, fetchLimit-start)
		options := database.FindOptions{Where: where, Select: []string{"id", "createdAt"}, Order: byCreation, Limit: &limit, Offset: start}
		if len(tags) != 0 {
			options.Select = append(options.Select, "tags")
			options.AsText = []string{"tags"}
		}
		rows, err := store.FindMany(ctx, table, options)
		if err != nil {
			return err
		}
		for _, row := range rows {
			if len(tags) != 0 {
				values, err := resourcewire.DecodeJSON[[]string](row["tags"])
				if err != nil {
					return err
				}
				if !slices.ContainsFunc(values, func(value string) bool { return slices.Contains(tags, value) }) {
					continue
				}
			}
			id := resourcewire.ID(row["id"])
			entry, exists := entries[id]
			if !exists {
				entry = listEntry{id: id, position: len(entries)}
			}
			entry.createdAt = resourcewire.Time(row["createdAt"])
			entries[id] = entry
		}
		if len(rows) < limit {
			return nil
		}
		start += limit
	}
	return nil
}

func (s *Service) List(ctx context.Context, query Query) (Page, error) {
	limit := query.Limit
	if limit == 0 {
		limit = 50
	}
	limit = min(500, max(1, limit))
	offset := query.Offset
	result := Page{Data: []Template{}, Limit: limit, Offset: offset}
	window := min(offset, int64(math.MaxInt)-limit) + limit
	fetchLimit := int(min(10_000, max(200, window)))
	var common []database.Condition
	if query.ResourceType != "" {
		if !validString(query.ResourceType, 1, 255) {
			return result, nil
		}
		common = append(common, eq("resourceType", query.ResourceType))
	}
	if query.CreatedBy != "" {
		if !uuid.Valid(query.CreatedBy) {
			return result, nil
		}
		common = append(common, eq("createdBy", query.CreatedBy))
	}
	entries := make(map[string]listEntry)
	if err := listEntries(ctx, s.store, append(slices.Clone(common), eq("isPublic", true)), query.Tags, entries, fetchLimit); err != nil {
		return Page{}, err
	}
	if !query.PublicOnly && uuid.Valid(query.ViewerID) && (query.CreatedBy == "" || query.CreatedBy == query.ViewerID) {
		if err := listEntries(ctx, s.store, append(common, eq("createdBy", query.ViewerID)), query.Tags, entries, fetchLimit); err != nil {
			return Page{}, err
		}
	}
	result.Total = len(entries)
	if offset >= int64(result.Total) {
		return result, nil
	}
	start, end := templateSliceIndex(offset, result.Total), templateSliceIndex(offset+limit, result.Total)
	if start >= end {
		return result, nil
	}
	ordered := make([]listEntry, 0, len(entries))
	for _, entry := range entries {
		ordered = append(ordered, entry)
	}
	slices.SortFunc(ordered, func(a, b listEntry) int {
		if order := strings.Compare(b.createdAt, a.createdAt); order != 0 {
			return order
		}
		return cmp.Compare(a.position, b.position)
	})
	selected := ordered[start:end]
	ids := make([]string, 0, len(selected))
	for _, entry := range selected {
		ids = append(ids, entry.id)
	}
	rows, err := selectRows(ctx, s.store, []database.Condition{{Field: "id", Operator: database.In, Value: ids}}, len(ids), 0)
	if err != nil {
		return Page{}, err
	}
	visible := make(map[string]Template, len(rows))
	for _, row := range rows {
		if row.Public || !query.PublicOnly && CanEdit(row, query.ViewerID) {
			visible[row.ID] = row
		}
	}
	for _, id := range ids {
		if row, ok := visible[id]; ok {
			result.Data = append(result.Data, row)
		}
	}
	return result, nil
}

func templateSliceIndex(index int64, total int) int {
	if index < 0 {
		index += int64(total)
	}
	return int(min(int64(total), max(0, index)))
}
