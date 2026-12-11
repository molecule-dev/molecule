package property

import (
	"context"
	"errors"
	"math"
	"strings"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const units = "property_units"
const photos = "property_photos"
const amenities = "property_amenities"

type UnitInput struct {
	Name             string   `json:"name"`
	Description      *string  `json:"description"`
	Floor            *int64   `json:"floor"`
	Bedrooms         *int64   `json:"bedrooms"`
	Bathrooms        *int64   `json:"bathrooms"`
	MaxOccupancy     *int64   `json:"maxOccupancy"`
	AreaSquareMetres *float64 `json:"areaSquareMetres"`
	IsAvailable      *bool    `json:"isAvailable"`
}

type Unit struct {
	ID               string   `json:"id"`
	PropertyID       string   `json:"propertyId"`
	Name             string   `json:"name"`
	Description      *string  `json:"description"`
	Floor            *int64   `json:"floor"`
	Bedrooms         *int64   `json:"bedrooms"`
	Bathrooms        *int64   `json:"bathrooms"`
	MaxOccupancy     *int64   `json:"maxOccupancy"`
	AreaSquareMetres *float64 `json:"areaSquareMetres"`
	IsAvailable      bool     `json:"isAvailable"`
	CreatedAt        string   `json:"createdAt"`
	UpdatedAt        string   `json:"updatedAt"`
}

type PhotoInput struct {
	URL      string  `json:"url"`
	Caption  *string `json:"caption"`
	Position int64   `json:"position"`
}

type Photo struct {
	ID         string  `json:"id"`
	PropertyID string  `json:"propertyId"`
	URL        string  `json:"url"`
	Caption    *string `json:"caption"`
	Position   int64   `json:"position"`
	CreatedAt  string  `json:"createdAt"`
}

type AmenityInput struct {
	Code  string `json:"code"`
	Label string `json:"label"`
}

type Amenity struct {
	ID         string `json:"id"`
	PropertyID string `json:"propertyId"`
	Code       string `json:"code"`
	Label      string `json:"label"`
	CreatedAt  string `json:"createdAt"`
}

func listChildren[T any](ctx context.Context, c *Catalog, actor, id, table string, decode func(database.Record) T, order ...database.Order) ([]T, error) {
	if _, err := c.Read(ctx, actor, id); err != nil {
		return nil, err
	}
	order = append(order, database.Order{Field: "createdAt", Chronological: true}, database.Order{Field: "id"})
	rows, err := c.store.FindMany(ctx, table, database.FindOptions{Where: []database.Condition{equal("propertyId", id)}, Order: order})
	if err != nil {
		return nil, err
	}
	// A listing can become private while its children are being read.
	if _, err := c.Read(ctx, actor, id); err != nil {
		return nil, err
	}
	result := make([]T, 0, len(rows))
	for _, row := range rows {
		result = append(result, decode(row))
	}
	return result, nil
}

func (c *Catalog) Units(ctx context.Context, actor, id string) ([]Unit, error) {
	return listChildren(ctx, c, actor, id, units, unitFromRow)
}

func (c *Catalog) Photos(ctx context.Context, actor, id string) ([]Photo, error) {
	return listChildren(ctx, c, actor, id, photos, photoFromRow, database.Order{Field: "position"})
}

func (c *Catalog) Amenities(ctx context.Context, actor, id string) ([]Amenity, error) {
	return listChildren(ctx, c, actor, id, amenities, amenityFromRow)
}

func (c *Catalog) CreateUnit(ctx context.Context, actor, id string, input UnitInput) (Unit, error) {
	var result Unit
	err := c.withOwner(ctx, actor, id, func(ctx context.Context, tx database.DataStore) error {
		name := strings.TrimSpace(input.Name)
		if name == "" || !validText(name, 120) {
			return ErrUnitName
		}
		if input.Description != nil && !validText(*input.Description, 0) ||
			input.AreaSquareMetres != nil && !inRange(*input.AreaSquareMetres, 0, math.MaxFloat64) {
			return ErrInvalidFields
		}
		if input.Floor != nil && (*input.Floor < math.MinInt32 || *input.Floor > math.MaxInt32) {
			return ErrInvalidFields
		}
		for _, number := range []*int64{input.Bedrooms, input.Bathrooms, input.MaxOccupancy} {
			if number != nil && (*number < 0 || *number > math.MaxInt32) {
				return ErrInvalidFields
			}
		}
		now := c.clock().UTC()
		row, err := tx.Create(ctx, units, database.Record{"id": uuid.New(), "propertyId": id, "name": name, "description": input.Description,
			"floor": input.Floor, "bedrooms": input.Bedrooms, "bathrooms": input.Bathrooms, "maxOccupancy": input.MaxOccupancy,
			"areaSquareMetres": input.AreaSquareMetres, "isAvailable": input.IsAvailable == nil || *input.IsAvailable, "createdAt": now, "updatedAt": now})
		if err != nil {
			return err
		}
		count, err := tx.Count(ctx, units, []database.Condition{equal("propertyId", id)})
		if err != nil {
			return err
		}
		if _, err := tx.UpdateByID(ctx, table, id, database.Record{"unitCount": count, "updatedAt": now}); err != nil {
			return err
		}
		result = unitFromRow(row.Data)
		return nil
	})
	return result, err
}

func (c *Catalog) CreatePhoto(ctx context.Context, actor, id string, input PhotoInput) (Photo, error) {
	var result Photo
	err := c.withOwner(ctx, actor, id, func(ctx context.Context, tx database.DataStore) error {
		location := strings.TrimSpace(input.URL)
		if !photoURL(location) {
			return ErrPhotoURL
		}
		if input.Position < math.MinInt32 || input.Position > math.MaxInt32 || input.Caption != nil && !validText(*input.Caption, 0) {
			return ErrInvalidFields
		}
		row, err := tx.Create(ctx, photos, database.Record{"id": uuid.New(), "propertyId": id, "url": location,
			"caption": input.Caption, "position": input.Position, "createdAt": c.clock().UTC()})
		if err == nil {
			result = photoFromRow(row.Data)
		}
		return err
	})
	return result, err
}

func (c *Catalog) CreateAmenity(ctx context.Context, actor, id string, input AmenityInput) (Amenity, error) {
	var result Amenity
	err := c.withOwner(ctx, actor, id, func(ctx context.Context, tx database.DataStore) error {
		code, label := strings.TrimSpace(input.Code), strings.TrimSpace(input.Label)
		if code == "" || label == "" || !validText(code, 64) || !validText(label, 160) {
			return ErrAmenityFields
		}
		row, err := tx.Create(ctx, amenities, database.Record{"id": uuid.New(), "propertyId": id, "code": code,
			"label": label, "createdAt": c.clock().UTC()})
		if err == nil {
			result = amenityFromRow(row.Data)
		}
		return err
	})
	var duplicate *database.UniqueViolation
	if errors.As(err, &duplicate) {
		err = ErrAmenityExists
	}
	return result, err
}

func unitFromRow(row database.Record) Unit {
	return Unit{ID: resourcewire.ID(row["id"]), PropertyID: resourcewire.ID(row["propertyId"]), Name: stringField(row, "name"),
		Description: resourcewire.OptionalString(row["description"]), Floor: whole(row, "floor"), Bedrooms: whole(row, "bedrooms"),
		Bathrooms: whole(row, "bathrooms"), MaxOccupancy: whole(row, "maxOccupancy"), AreaSquareMetres: decimal(row, "areaSquareMetres"),
		IsAvailable: resourcewire.Bool(row["isAvailable"]), CreatedAt: resourcewire.Time(row["createdAt"]), UpdatedAt: resourcewire.Time(row["updatedAt"])}
}

func photoFromRow(row database.Record) Photo {
	var position int64
	if number := whole(row, "position"); number != nil {
		position = *number
	}
	return Photo{ID: resourcewire.ID(row["id"]), PropertyID: resourcewire.ID(row["propertyId"]), URL: stringField(row, "url"),
		Caption: resourcewire.OptionalString(row["caption"]), Position: position, CreatedAt: resourcewire.Time(row["createdAt"])}
}

func amenityFromRow(row database.Record) Amenity {
	return Amenity{ID: resourcewire.ID(row["id"]), PropertyID: resourcewire.ID(row["propertyId"]), Code: stringField(row, "code"),
		Label: stringField(row, "label"), CreatedAt: resourcewire.Time(row["createdAt"])}
}
