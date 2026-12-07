// Package roomtype handles public room listings and authorized inventory edits.
package roomtype

import (
	"context"
	"errors"
	"math"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/permissions"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const table = "room_types"

var (
	ErrForbidden = errors.New("room type: permission required")
	ErrNotFound  = errors.New("room type: room type not found")
	ErrFields    = errors.New("room type: required fields missing or invalid")
	ErrCapacity  = errors.New("room type: invalid capacity")
	ErrRate      = errors.New("room type: invalid base rate")
	ErrUnits     = errors.New("room type: invalid total units")
)

type RoomType struct {
	ID            string          `json:"id"`
	PropertyID    string          `json:"propertyId"`
	Name          string          `json:"name"`
	Description   string          `json:"description,omitempty"`
	Capacity      int64           `json:"capacity"`
	BaseRateCents int64           `json:"baseRateCents"`
	Currency      string          `json:"currency"`
	Amenities     []string        `json:"amenities"`
	Photos        []string        `json:"photos"`
	TotalUnits    int64           `json:"totalUnits"`
	Active        bool            `json:"active"`
	Metadata      *map[string]any `json:"metadata,omitempty"`
	CreatedAt     string          `json:"createdAt"`
	UpdatedAt     string          `json:"updatedAt"`
}

type Input struct {
	Name          resourcewire.Optional[*string]        `json:"name"`
	Description   resourcewire.Optional[*string]        `json:"description"`
	Capacity      resourcewire.Optional[*int64]         `json:"capacity"`
	BaseRateCents resourcewire.Optional[*int64]         `json:"baseRateCents"`
	Currency      resourcewire.Optional[*string]        `json:"currency"`
	Amenities     resourcewire.Optional[[]string]       `json:"amenities"`
	Photos        resourcewire.Optional[[]string]       `json:"photos"`
	TotalUnits    resourcewire.Optional[*int64]         `json:"totalUnits"`
	Active        resourcewire.Optional[*bool]          `json:"active"`
	Metadata      resourcewire.Optional[map[string]any] `json:"metadata"`
}

type Create struct {
	PropertyID string `json:"propertyId"`
	Input
}

type Query struct {
	PropertyID  string
	ActiveOnly  bool
	MinCapacity *int64
	Page, Limit int64
}

type Page struct {
	Data  []RoomType `json:"data"`
	Total int64      `json:"total"`
	Page  int64      `json:"page"`
	Limit int64      `json:"limit"`
}

type Catalog struct {
	store  database.DataStore
	access permissions.Provider
	clock  func() time.Time
}

func New(store database.DataStore, access permissions.Provider, clock func() time.Time) *Catalog {
	if clock == nil {
		clock = time.Now
	}
	return &Catalog{store: store, access: access, clock: clock}
}

// Editor is the capability issued to users with permission to manage room types.
type Editor struct{ catalog *Catalog }

func (c *Catalog) Editor(ctx context.Context, userID string) (*Editor, error) {
	if !permissions.UserAllowed(ctx, c.access, userID, "manage", "roomType") {
		return nil, ErrForbidden
	}
	return &Editor{catalog: c}, nil
}

func (c *Catalog) Read(ctx context.Context, id string) (RoomType, error) {
	if !uuid.Valid(id) {
		return RoomType{}, ErrNotFound
	}
	row, err := c.store.FindByID(ctx, table, id)
	if row == nil && err == nil {
		err = ErrNotFound
	}
	return fromRow(row), err
}

func (c *Catalog) List(ctx context.Context, query Query) (Page, error) {
	if query.Limit == 0 {
		query.Limit = 20
	}
	page := Page{Data: []RoomType{}, Page: max(1, query.Page), Limit: min(100, max(1, query.Limit))}
	where := make([]database.Condition, 0, 3)
	if query.PropertyID != "" {
		where = append(where, database.Condition{Field: "propertyId", Operator: database.Equal, Value: query.PropertyID})
	}
	if query.ActiveOnly {
		where = append(where, database.Condition{Field: "active", Operator: database.Equal, Value: true})
	}
	if query.MinCapacity != nil {
		if *query.MinCapacity > math.MaxInt32 {
			return page, nil
		}
		where = append(where, database.Condition{Field: "capacity", Operator: database.AtLeast, Value: max(0, *query.MinCapacity)})
	}
	var err error
	page.Total, err = c.store.Count(ctx, table, where)
	if err != nil || page.Page-1 > math.MaxInt/page.Limit || (page.Page-1)*page.Limit >= page.Total {
		return page, err
	}
	limit := int(page.Limit)
	rows, err := c.store.FindMany(ctx, table, database.FindOptions{Where: where, Limit: &limit, Offset: int((page.Page - 1) * page.Limit),
		Order: []database.Order{{Field: "capacity", Descending: true}, {Field: "id"}}})
	if err != nil {
		return Page{}, err
	}
	for _, row := range rows {
		page.Data = append(page.Data, fromRow(row))
	}
	return page, nil
}

func (e *Editor) Create(ctx context.Context, input Create) (RoomType, error) {
	if e == nil || e.catalog == nil {
		return RoomType{}, ErrForbidden
	}
	if !validText(&input.PropertyID) || !validText(input.Name.Value) || !validText(input.Currency.Value) {
		return RoomType{}, ErrFields
	}
	values, err := input.Input.record(true)
	if err != nil {
		return RoomType{}, err
	}
	now := e.catalog.clock().UTC()
	values["id"], values["propertyId"], values["createdAt"], values["updatedAt"] = uuid.New(), input.PropertyID, now, now
	row, err := e.catalog.store.Create(ctx, table, values)
	return fromRow(row.Data), err
}

func (e *Editor) Update(ctx context.Context, id string, input Input) (RoomType, error) {
	if e == nil || e.catalog == nil {
		return RoomType{}, ErrForbidden
	}
	values, err := input.record(false)
	if err != nil {
		return RoomType{}, err
	}
	if !uuid.Valid(id) {
		return RoomType{}, ErrNotFound
	}
	values["updatedAt"] = e.catalog.clock().UTC()
	row, err := e.catalog.store.UpdateByID(ctx, table, id, values)
	if err == nil && row.Data == nil {
		err = ErrNotFound
	}
	return fromRow(row.Data), err
}

func (e *Editor) Delete(ctx context.Context, id string) error {
	if e == nil || e.catalog == nil {
		return ErrForbidden
	}
	if !uuid.Valid(id) {
		return ErrNotFound
	}
	result, err := e.catalog.store.DeleteByID(ctx, table, id)
	if err == nil && result.Affected == 0 {
		return ErrNotFound
	}
	return err
}

func validText(value *string) bool {
	return value != nil && *value != "" && !strings.ContainsRune(*value, 0)
}

func (input Input) record(create bool) (database.Record, error) {
	values := make(database.Record)
	for _, field := range []struct {
		name  string
		input resourcewire.Optional[*string]
	}{{"name", input.Name}, {"currency", input.Currency}} {
		if create || field.input.Set {
			if !validText(field.input.Value) {
				return nil, ErrFields
			}
			values[field.name] = *field.input.Value
		}
	}
	for _, field := range []struct {
		name    string
		input   resourcewire.Optional[*int64]
		minimum int64
		err     error
	}{{"capacity", input.Capacity, 1, ErrCapacity}, {"baseRateCents", input.BaseRateCents, 0, ErrRate}, {"totalUnits", input.TotalUnits, 0, ErrUnits}} {
		if create || field.input.Set {
			value := field.input.Value
			if value == nil || *value < field.minimum || *value > math.MaxInt32 {
				return nil, field.err
			}
			values[field.name] = *value
		}
	}
	if input.Description.Set {
		if input.Description.Value != nil && strings.ContainsRune(*input.Description.Value, 0) {
			return nil, ErrFields
		}
		values["description"] = input.Description.Value
	}
	if input.Active.Set {
		if input.Active.Value == nil {
			return nil, ErrFields
		}
		values["active"] = *input.Active.Value
	}
	for _, field := range []struct {
		name  string
		input resourcewire.Optional[[]string]
	}{{"amenities", input.Amenities}, {"photos", input.Photos}} {
		if create || field.input.Set {
			items := field.input.Value
			if items == nil {
				items = []string{}
			}
			value, err := resourcewire.JSONText(items, false)
			if err != nil {
				return nil, err
			}
			values[field.name] = value
		}
	}
	if input.Metadata.Set {
		value, err := resourcewire.JSONText(input.Metadata.Value, input.Metadata.Value == nil)
		if err != nil {
			return nil, err
		}
		values["metadata"] = value
	}
	return values, nil
}

func fromRow(row database.Record) RoomType {
	text := func(key string) string { value, _ := row[key].(string); return value }
	number := func(key string) int64 {
		switch value := row[key].(type) {
		case int32:
			return int64(value)
		case int64:
			return value
		case int:
			return int64(value)
		default:
			return 0
		}
	}
	metadata, _ := resourcewire.DecodeJSON[*map[string]any](row["metadata"])
	return RoomType{ID: resourcewire.ID(row["id"]), PropertyID: text("propertyId"), Name: text("name"), Description: text("description"),
		Capacity: number("capacity"), BaseRateCents: number("baseRateCents"), Currency: text("currency"), TotalUnits: number("totalUnits"),
		Amenities: stringList(row["amenities"]), Photos: stringList(row["photos"]), Active: resourcewire.Bool(row["active"]),
		Metadata: metadata, CreatedAt: resourcewire.Time(row["createdAt"]), UpdatedAt: resourcewire.Time(row["updatedAt"])}
}

func stringList(value any) []string {
	items, _ := resourcewire.DecodeJSON[[]any](value)
	result := make([]string, 0, len(items))
	for _, item := range items {
		if text, ok := item.(string); ok {
			result = append(result, text)
		}
	}
	return result
}
