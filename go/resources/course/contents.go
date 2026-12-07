package course

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

func moduleFromRow(row database.Record) Module {
	return Module{ID: idField(row, "id"), CourseID: idField(row, "course_id"), Title: text(row, "title"), SortOrder: number(row, "sort_order"),
		CreatedAt: resourcewire.Time(row["created_at"]), UpdatedAt: resourcewire.Time(row["updated_at"])}
}

func moduleValues(input ModuleInput, create bool) (database.Record, error) {
	if (create || input.Title != nil) && (input.Title == nil || !validTitle(*input.Title)) || !validOrder(input.SortOrder) {
		return nil, ErrInput
	}
	values := make(database.Record)
	if input.Title != nil {
		values["title"] = *input.Title
	}
	if input.SortOrder != nil {
		values["sort_order"] = *input.SortOrder
	}
	return values, nil
}

func (o *Organization) CreateModule(ctx context.Context, courseID string, input ModuleInput) (Module, error) {
	if _, err := o.ReadCourse(ctx, courseID); err != nil {
		return Module{}, err
	}
	values, err := moduleValues(input, true)
	if err != nil {
		return Module{}, err
	}
	values["course_id"] = courseID
	row, err := o.create(ctx, modules, values, "created_at")
	return moduleFromRow(row), err
}

func (o *Organization) ReadModule(ctx context.Context, id string) (Module, error) {
	row, err := o.find(ctx, modules, id)
	if err != nil {
		return Module{}, err
	}
	result := moduleFromRow(row)
	if _, err := o.ReadCourse(ctx, result.CourseID); err != nil {
		return Module{}, err
	}
	return result, nil
}

func (o *Organization) ListModules(ctx context.Context, courseID string) ([]Module, error) {
	if _, err := o.ReadCourse(ctx, courseID); err != nil {
		return nil, err
	}
	rows, err := o.service.store.FindMany(ctx, modules, database.FindOptions{Where: []database.Condition{eq("course_id", courseID)},
		Order: []database.Order{{Field: "sort_order"}, {Field: "id"}}})
	if err != nil {
		return nil, err
	}
	result := make([]Module, 0, len(rows))
	for _, row := range rows {
		result = append(result, moduleFromRow(row))
	}
	return result, nil
}

func (o *Organization) UpdateModule(ctx context.Context, id string, input ModuleInput) (Module, error) {
	if _, err := o.ReadModule(ctx, id); err != nil {
		return Module{}, err
	}
	values, err := moduleValues(input, false)
	if err != nil {
		return Module{}, err
	}
	row, err := o.update(ctx, modules, id, values)
	return moduleFromRow(row), err
}

func (o *Organization) DeleteModule(ctx context.Context, id string) (bool, error) {
	if _, err := o.ReadModule(ctx, id); err != nil {
		if errors.Is(err, ErrNotFound) {
			return false, nil
		}
		return false, err
	}
	return o.remove(ctx, modules, id)
}

var itemProjection = []string{"id", "module_id", "kind", "payload", "sort_order", "created_at", "updated_at"}

func itemFromRow(row database.Record) (ModuleItem, error) {
	payload, err := resourcewire.RawJSON(row["payload"])
	if err != nil {
		return ModuleItem{}, err
	}
	return ModuleItem{ID: idField(row, "id"), ModuleID: idField(row, "module_id"), Kind: ItemKind(text(row, "kind")), Payload: payload,
		SortOrder: number(row, "sort_order"), CreatedAt: resourcewire.Time(row["created_at"]), UpdatedAt: resourcewire.Time(row["updated_at"])}, nil
}

func itemValues(input ItemInput, create bool) (database.Record, error) {
	if (create || input.Kind != nil) && (input.Kind == nil || !validKind(*input.Kind)) || !validOrder(input.SortOrder) {
		return nil, ErrInput
	}
	values := make(database.Record)
	if input.Kind != nil {
		values["kind"] = *input.Kind
	}
	if input.SortOrder != nil {
		values["sort_order"] = *input.SortOrder
	}
	if input.Payload != nil {
		if len(input.Payload) > 1<<20 || !json.Valid(input.Payload) {
			return nil, ErrInput
		}
		values["payload"] = string(input.Payload)
	} else if create {
		values["payload"] = "{}"
	}
	return values, nil
}

func (o *Organization) CreateItem(ctx context.Context, moduleID string, input ItemInput) (ModuleItem, error) {
	if _, err := o.ReadModule(ctx, moduleID); err != nil {
		return ModuleItem{}, err
	}
	values, err := itemValues(input, true)
	if err != nil {
		return ModuleItem{}, err
	}
	values["module_id"] = moduleID
	row, err := o.create(ctx, items, values, "created_at")
	if err != nil {
		return ModuleItem{}, err
	}
	row["payload"] = values["payload"]
	return itemFromRow(row)
}

func (o *Organization) ReadItem(ctx context.Context, id string) (ModuleItem, error) {
	if !uuid.Valid(id) {
		return ModuleItem{}, ErrNotFound
	}
	limit := 1
	rows, err := o.service.store.FindMany(ctx, items, database.FindOptions{Select: itemProjection, AsText: []string{"payload"},
		Where: []database.Condition{eq("id", id)}, Limit: &limit})
	if err != nil {
		return ModuleItem{}, err
	}
	if len(rows) == 0 {
		return ModuleItem{}, ErrNotFound
	}
	if _, err := o.ReadModule(ctx, idField(rows[0], "module_id")); err != nil {
		return ModuleItem{}, err
	}
	return itemFromRow(rows[0])
}

func (o *Organization) ListItems(ctx context.Context, moduleID string) ([]ModuleItem, error) {
	if _, err := o.ReadModule(ctx, moduleID); err != nil {
		return nil, err
	}
	rows, err := o.service.store.FindMany(ctx, items, database.FindOptions{Select: itemProjection, AsText: []string{"payload"},
		Where: []database.Condition{eq("module_id", moduleID)}, Order: []database.Order{{Field: "sort_order"}, {Field: "id"}}})
	if err != nil {
		return nil, err
	}
	result := make([]ModuleItem, 0, len(rows))
	for _, row := range rows {
		item, err := itemFromRow(row)
		if err != nil {
			return nil, err
		}
		result = append(result, item)
	}
	return result, nil
}

func (o *Organization) UpdateItem(ctx context.Context, id string, input ItemInput) (ModuleItem, error) {
	if _, err := o.ReadItem(ctx, id); err != nil {
		return ModuleItem{}, err
	}
	values, err := itemValues(input, false)
	if err != nil {
		return ModuleItem{}, err
	}
	if _, err := o.update(ctx, items, id, values); err != nil {
		return ModuleItem{}, err
	}
	return o.ReadItem(ctx, id)
}

func (o *Organization) DeleteItem(ctx context.Context, id string) (bool, error) {
	if _, err := o.ReadItem(ctx, id); err != nil {
		if errors.Is(err, ErrNotFound) {
			return false, nil
		}
		return false, err
	}
	return o.remove(ctx, items, id)
}
