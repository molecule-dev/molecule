// Package property manages published listings and their owner-scoped details.
package property

import (
	"context"
	"errors"
	"math"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/utilities/slug"
)

const table = "properties"

var (
	ErrNotFound        = errors.New("property: listing not found")
	ErrForbidden       = errors.New("property: listing belongs to another account")
	ErrNameRequired    = errors.New("property: name is required")
	ErrAddressRequired = errors.New("property: address, city and country are required")
	ErrInvalidName     = errors.New("property: invalid name")
	ErrInvalidFields   = errors.New("property: invalid listing fields")
	ErrUnitName        = errors.New("property: unit name is required")
	ErrPhotoURL        = errors.New("property: photo URL is required")
	ErrAmenityFields   = errors.New("property: amenity code and label are required")
	ErrAmenityExists   = errors.New("property: listing already has this amenity")
)

type Status string
type Type string

const (
	Draft    Status = "draft"
	Active   Status = "active"
	Inactive Status = "inactive"
	Archived Status = "archived"

	Apartment  Type = "apartment"
	House      Type = "house"
	Condo      Type = "condo"
	Townhouse  Type = "townhouse"
	Hotel      Type = "hotel"
	Commercial Type = "commercial"
	Land       Type = "land"
	Other      Type = "other"
)

type Property struct {
	ID            string   `json:"id"`
	OwnerID       *string  `json:"ownerId"`
	Name          string   `json:"name"`
	Slug          string   `json:"slug"`
	Description   *string  `json:"description"`
	Type          Type     `json:"type"`
	Status        Status   `json:"status"`
	AddressLine1  string   `json:"addressLine1"`
	AddressLine2  *string  `json:"addressLine2"`
	City          string   `json:"city"`
	Region        *string  `json:"region"`
	PostalCode    *string  `json:"postalCode"`
	CountryCode   string   `json:"countryCode"`
	Latitude      *float64 `json:"latitude"`
	Longitude     *float64 `json:"longitude"`
	UnitCount     int64    `json:"unitCount"`
	CoverImageURL *string  `json:"coverImageUrl"`
	CreatedAt     string   `json:"createdAt"`
	UpdatedAt     string   `json:"updatedAt"`
	DeletedAt     *string  `json:"deletedAt"`
}

type Input struct {
	Name          resourcewire.Optional[*string]  `json:"name"`
	Description   resourcewire.Optional[*string]  `json:"description"`
	Type          resourcewire.Optional[*string]  `json:"type"`
	Status        resourcewire.Optional[*string]  `json:"status"`
	AddressLine1  resourcewire.Optional[*string]  `json:"addressLine1"`
	AddressLine2  resourcewire.Optional[*string]  `json:"addressLine2"`
	City          resourcewire.Optional[*string]  `json:"city"`
	Region        resourcewire.Optional[*string]  `json:"region"`
	PostalCode    resourcewire.Optional[*string]  `json:"postalCode"`
	CountryCode   resourcewire.Optional[*string]  `json:"countryCode"`
	Latitude      resourcewire.Optional[*float64] `json:"latitude"`
	Longitude     resourcewire.Optional[*float64] `json:"longitude"`
	CoverImageURL resourcewire.Optional[*string]  `json:"coverImageUrl"`
}

type Query struct {
	Status, Type, City string
	Page, PerPage      int64
}

type Page struct {
	Data    []Property `json:"data"`
	Page    int64      `json:"page"`
	PerPage int64      `json:"perPage"`
}

type Catalog struct {
	store database.TransactionalDataStore
	clock func() time.Time
}

func New(store database.TransactionalDataStore, clock func() time.Time) *Catalog {
	if clock == nil {
		clock = time.Now
	}
	return &Catalog{store: store, clock: clock}
}

func equal(key string, value any) database.Condition {
	return database.Condition{Field: key, Operator: database.Equal, Value: value}
}

var notDeleted = database.Condition{Field: "deletedAt", Operator: database.IsNull}

func byID(ctx context.Context, store database.DataStore, id string) (Property, error) {
	if !uuid.Valid(id) {
		return Property{}, ErrNotFound
	}
	row, err := store.FindOne(ctx, table, []database.Condition{equal("id", id), notDeleted})
	if row == nil && err == nil {
		err = ErrNotFound
	}
	return fromRow(row), err
}

func (p Property) owns(actor string) bool {
	return actor != "" && p.OwnerID != nil && *p.OwnerID == actor
}

func (c *Catalog) Read(ctx context.Context, actor, id string) (Property, error) {
	property, err := byID(ctx, c.store, id)
	if err != nil {
		return Property{}, err
	}
	if property.Status != Active && !property.owns(actor) {
		return Property{}, ErrNotFound
	}
	return property, nil
}

func (c *Catalog) List(ctx context.Context, actor string, query Query) (Page, error) {
	if query.PerPage == 0 {
		query.PerPage = 20
	}
	page := Page{Data: []Property{}, Page: max(1, query.Page), PerPage: min(100, max(1, query.PerPage))}
	if page.Page-1 > math.MaxInt/page.PerPage {
		return page, nil
	}
	where := []database.Condition{notDeleted}
	if actor != "" && query.Status != "" && query.Status != string(Active) {
		where = append(where, equal("status", query.Status), equal("ownerId", actor))
	} else {
		where = append(where, equal("status", Active))
	}
	if query.Type != "" {
		where = append(where, equal("type", query.Type))
	}
	if query.City != "" {
		where = append(where, equal("city", query.City))
	}
	limit := int(page.PerPage)
	rows, err := c.store.FindMany(ctx, table, database.FindOptions{Where: where, Limit: &limit, Offset: int((page.Page - 1) * page.PerPage),
		Order: []database.Order{{Field: "createdAt", Descending: true, Chronological: true}, {Field: "id"}}})
	if err != nil {
		return Page{}, err
	}
	for _, row := range rows {
		page.Data = append(page.Data, fromRow(row))
	}
	return page, nil
}

func (c *Catalog) Create(ctx context.Context, actor string, input Input) (Property, error) {
	if actor == "" {
		return Property{}, ErrForbidden
	}
	name := trimmed(input.Name.Value)
	if name == "" {
		return Property{}, ErrNameRequired
	}
	address, city, country := trimmed(input.AddressLine1.Value), trimmed(input.City.Value), trimmed(input.CountryCode.Value)
	if address == "" || city == "" || country == "" {
		return Property{}, ErrAddressRequired
	}
	options := slug.Options{MaxLength: 255}
	if slug.Slugify(name, options) == "" || !validText(name, 255) {
		return Property{}, ErrInvalidName
	}
	input.Name.Value, input.AddressLine1.Value, input.City.Value, input.CountryCode.Value = &name, &address, &city, &country
	values, err := input.record(true)
	if err != nil {
		return Property{}, err
	}
	now := c.clock().UTC()
	values["id"], values["ownerId"], values["unitCount"], values["createdAt"], values["updatedAt"] = uuid.New(), actor, 0, now, now
	for range 8 {
		label, err := slug.UniqueInTable(ctx, c.store, table, "slug", name, "", slug.UniqueOptions{Options: options})
		if err != nil {
			return Property{}, err
		}
		values["slug"] = label
		result, err := c.store.Create(ctx, table, values)
		var duplicate *database.UniqueViolation
		if !errors.As(err, &duplicate) {
			return fromRow(result.Data), err
		}
	}
	return Property{}, errors.New("property: slug could not be reserved")
}

// withOwner serializes updates and child creation against publication or deletion.
func (c *Catalog) withOwner(ctx context.Context, actor, id string, change func(context.Context, database.DataStore) error) error {
	return c.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		property, err := byID(ctx, tx, id)
		if err != nil {
			return err
		}
		if !property.owns(actor) {
			return ErrForbidden
		}
		locked, err := tx.UpdateMany(ctx, table, []database.Condition{equal("id", id), equal("ownerId", actor), notDeleted},
			database.Record{"id": id})
		if err != nil {
			return err
		}
		if locked.Affected == 0 {
			return ErrNotFound
		}
		return change(ctx, tx)
	})
}

func (c *Catalog) Update(ctx context.Context, actor, id string, input Input) (Property, error) {
	var result Property
	err := c.withOwner(ctx, actor, id, func(ctx context.Context, tx database.DataStore) error {
		values, err := input.record(false)
		if err != nil {
			return err
		}
		values["updatedAt"] = c.clock().UTC()
		row, err := tx.UpdateByID(ctx, table, id, values)
		if err == nil {
			result = fromRow(row.Data)
		}
		return err
	})
	return result, err
}

func (c *Catalog) Delete(ctx context.Context, actor, id string) error {
	return c.withOwner(ctx, actor, id, func(ctx context.Context, tx database.DataStore) error {
		now := c.clock().UTC()
		_, err := tx.UpdateByID(ctx, table, id, database.Record{"deletedAt": now, "updatedAt": now})
		return err
	})
}

func trimmed(text *string) string {
	if text == nil {
		return ""
	}
	return strings.TrimSpace(*text)
}

func validText(text string, maxLength int) bool {
	return !strings.ContainsRune(text, 0) && (maxLength == 0 || utf8.RuneCountInString(text) <= maxLength)
}

func stringField(row database.Record, key string) string { text, _ := row[key].(string); return text }

func whole(row database.Record, key string) *int64 {
	var number int64
	switch value := row[key].(type) {
	case int:
		number = int64(value)
	case int32:
		number = int64(value)
	case int64:
		number = value
	default:
		return nil
	}
	return &number
}

func decimal(row database.Record, key string) *float64 {
	switch value := row[key].(type) {
	case float64:
		return &value
	case int64:
		number := float64(value)
		return &number
	default:
		return nil
	}
}

func fromRow(row database.Record) Property {
	var count int64
	if number := whole(row, "unitCount"); number != nil {
		count = *number
	}
	return Property{ID: resourcewire.ID(row["id"]), OwnerID: resourcewire.OptionalString(row["ownerId"]),
		Name: stringField(row, "name"), Slug: stringField(row, "slug"), Description: resourcewire.OptionalString(row["description"]),
		Type: Type(stringField(row, "type")), Status: Status(stringField(row, "status")), AddressLine1: stringField(row, "addressLine1"),
		AddressLine2: resourcewire.OptionalString(row["addressLine2"]), City: stringField(row, "city"), Region: resourcewire.OptionalString(row["region"]),
		PostalCode: resourcewire.OptionalString(row["postalCode"]), CountryCode: stringField(row, "countryCode"), Latitude: decimal(row, "latitude"),
		Longitude: decimal(row, "longitude"), UnitCount: count, CoverImageURL: resourcewire.OptionalString(row["coverImageUrl"]),
		CreatedAt: resourcewire.Time(row["createdAt"]), UpdatedAt: resourcewire.Time(row["updatedAt"]), DeletedAt: resourcewire.OptionalTime(row["deletedAt"])}
}
