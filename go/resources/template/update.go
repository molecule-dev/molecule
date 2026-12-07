package template

import (
	"context"
	"encoding/json"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

func updateValues(input UpdateInput) (database.Record, error) {
	if err := validateFields(input.Description.Value, input.Variables.Value, input.Tags.Value); err != nil {
		return nil, err
	}
	values := make(database.Record)
	if input.Name.Set {
		if !validString(input.Name.Value, 1, 255) {
			return nil, &InvalidInput{"name"}
		}
		values["name"] = input.Name.Value
	}
	if input.Description.Set {
		values["description"] = input.Description.Value
	}
	if input.Snapshot != nil {
		if !json.Valid(input.Snapshot) {
			return nil, &InvalidInput{"snapshot"}
		}
		values["snapshot"] = string(input.Snapshot)
	}
	if input.Variables.Set || input.Tags.Set {
		if input.Variables.Set && input.Variables.Value == nil {
			return nil, &InvalidInput{"variables"}
		}
		if input.Tags.Set && input.Tags.Value == nil {
			return nil, &InvalidInput{"tags"}
		}
		variables, tags, err := encodeCollections(input.Variables.Value, input.Tags.Value)
		if err != nil {
			return nil, err
		}
		if input.Variables.Set {
			values["variables"] = variables
		}
		if input.Tags.Set {
			values["tags"] = tags
		}
	}
	if input.Public != nil {
		values["isPublic"] = *input.Public
	}
	return values, nil
}

func (s *Service) edit(ctx context.Context, viewer, id string, action func(context.Context, database.DataStore, Template) error) error {
	if !uuid.Valid(id) {
		return ErrNotFound
	}
	if !uuid.Valid(viewer) {
		return ErrForbidden
	}
	return s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		if err := resourcewire.LockShard(ctx, tx, LockTable, id); err != nil {
			return err
		}
		existing, err := readID(ctx, tx, id)
		if err != nil {
			return err
		}
		if !CanEdit(existing, viewer) {
			return ErrForbidden
		}
		return action(ctx, tx, existing)
	})
}

func (s *Service) Update(ctx context.Context, viewer, id string, input UpdateInput) (Template, error) {
	values, err := updateValues(input)
	if err != nil {
		return Template{}, err
	}
	var result Template
	err = s.edit(ctx, viewer, id, func(ctx context.Context, tx database.DataStore, existing Template) error {
		if len(values) == 0 {
			result = existing
			return nil
		}
		values["version"], values["updatedAt"] = existing.Version+1, s.clock().UTC()
		if _, err := tx.UpdateByID(ctx, table, id, values); err != nil {
			return err
		}
		var err error
		result, err = readID(ctx, tx, id)
		return err
	})
	return result, err
}

func (s *Service) Delete(ctx context.Context, viewer, id string) error {
	return s.edit(ctx, viewer, id, func(ctx context.Context, tx database.DataStore, _ Template) error {
		_, err := tx.DeleteByID(ctx, table, id)
		return err
	})
}

func (s *Service) Instantiate(ctx context.Context, viewer, id string, values Values) (Instance, error) {
	item, err := s.Read(ctx, viewer, id)
	if err != nil {
		return Instance{}, err
	}
	return Instantiate(item.Snapshot, item.Variables, values)
}
