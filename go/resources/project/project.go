// Package project implements owner-scoped project storage and patch semantics.
package project

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"slices"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/utilities/slug"
)

const table = "projects"

type Type string

const (
	API            Type = "api"
	App            Type = "app"
	FullStack      Type = "full-stack"
	Static         Type = "static"
	StatusPage     Type = "status-page"
	StatusPageEdge Type = "status-page-edge"
)

var (
	ErrForbidden = errors.New("project: access denied")
	ErrRequired  = errors.New("project: name and type are required")
	ErrType      = errors.New("project: invalid project type")
	ErrInput     = errors.New("project: invalid fields")
)

func (kind Type) Valid() bool {
	switch kind {
	case API, App, FullStack, Static, StatusPage, StatusPageEdge:
		return true
	default:
		return false
	}
}

type Project struct {
	ID               string                     `json:"id"`
	UserID           string                     `json:"userId"`
	Name             string                     `json:"name"`
	Slug             string                     `json:"slug"`
	Type             Type                       `json:"projectType"`
	Framework        *string                    `json:"framework"`
	Packages         []string                   `json:"packages"`
	TemplateSlug     *string                    `json:"templateSlug"`
	BrandingSpec     map[string]json.RawMessage `json:"brandingSpec"`
	EnvVars          map[string]string          `json:"envVars"`
	SandboxID        *string                    `json:"sandboxId"`
	SandboxStatus    string                     `json:"sandboxStatus"`
	ProductionRegion *string                    `json:"productionRegion,omitempty"`
	LastActiveAt     *string                    `json:"lastActiveAt"`
	Settings         map[string]json.RawMessage `json:"settings"`
	CreatedAt        string                     `json:"createdAt"`
	UpdatedAt        string                     `json:"updatedAt"`
}

type CreateInput struct {
	Name             string   `json:"name"`
	Type             Type     `json:"projectType"`
	Framework        *string  `json:"framework"`
	Packages         []string `json:"packages"`
	Template         *string  `json:"template"`
	ProductionRegion *string  `json:"productionRegion"`
}

// Optional records whether a PATCH supplied a field, including a null value.
type Optional[T any] = resourcewire.Optional[T]

type UpdateInput struct {
	Name          Optional[*string]                    `json:"name"`
	Type          Optional[*Type]                      `json:"projectType"`
	Framework     Optional[*string]                    `json:"framework"`
	Packages      Optional[[]string]                   `json:"packages"`
	TemplateSlug  Optional[*string]                    `json:"templateSlug"`
	BrandingSpec  Optional[map[string]json.RawMessage] `json:"brandingSpec"`
	EnvVars       map[string]string                    `json:"envVars"`
	SandboxID     Optional[*string]                    `json:"sandboxId"`
	SandboxStatus Optional[*string]                    `json:"sandboxStatus"`
	Settings      map[string]json.RawMessage           `json:"settings"`
}

type Service struct {
	store database.TransactionalDataStore
	clock func() time.Time
}

func New(store database.TransactionalDataStore, clock func() time.Time) *Service {
	if clock == nil {
		clock = time.Now
	}
	return &Service{store: store, clock: clock}
}

// Owns tells polymorphic resources whether the actor owns a project.
func (s *Service) Owns(ctx context.Context, parent resourcewire.OwnerContext) (bool, error) {
	if !uuid.Valid(parent.UserID) || !uuid.Valid(parent.ResourceID) {
		return false, nil
	}
	total, err := s.store.Count(ctx, table, scope(parent.UserID, parent.ResourceID))
	return total == 1, err
}

func (s *Service) Create(ctx context.Context, owner string, input CreateInput) (Project, error) {
	if !uuid.Valid(owner) {
		return Project{}, ErrForbidden
	}
	if strings.TrimSpace(input.Name) == "" || input.Type == "" {
		return Project{}, ErrRequired
	}
	if !input.Type.Valid() {
		return Project{}, ErrType
	}
	packages := input.Packages
	if packages == nil {
		packages = []string{}
	}
	encoded, err := json.Marshal(packages)
	if err != nil {
		return Project{}, err
	}
	now := s.clock().UTC()
	for range 24 {
		name, err := slug.UniqueInTable(ctx, s.store, table, "slug", input.Name, "", slug.UniqueOptions{
			Options: slug.Options{MaxLength: 255}, Fallback: "project",
		})
		if err != nil {
			return Project{}, err
		}
		values := database.Record{"id": uuid.New(), "userId": owner, "name": input.Name,
			"slug": name, "projectType": string(input.Type), "framework": input.Framework, "packages": string(encoded),
			"envVars": "{}", "settings": "{}", "sandboxStatus": "stopped", "createdAt": now, "updatedAt": now}
		if input.ProductionRegion != nil {
			values["productionRegion"] = *input.ProductionRegion
		}
		result, err := s.store.Create(ctx, table, values)
		if err == nil {
			return decode(result.Data)
		}
		var conflict *database.UniqueViolation
		if !errors.As(err, &conflict) {
			return Project{}, err
		}
	}
	return Project{}, errors.New("project: concurrent slug allocation could not be completed")
}

func (s *Service) List(ctx context.Context, owner string) ([]Project, error) {
	if !uuid.Valid(owner) {
		return nil, ErrForbidden
	}
	rows, err := s.store.FindMany(ctx, table, database.FindOptions{Where: []database.Condition{equal("userId", owner)},
		Order: []database.Order{{Field: "updatedAt", Descending: true}, {Field: "id"}},
	})
	if err != nil {
		return nil, err
	}
	projects := make([]Project, 0, len(rows))
	for _, row := range rows {
		project, err := decode(row)
		if err != nil {
			return nil, err
		}
		projects = append(projects, project)
	}
	return projects, nil
}

func (s *Service) Get(ctx context.Context, owner, id string) (Project, error) {
	if !uuid.Valid(owner) || !uuid.Valid(id) {
		return Project{}, ErrForbidden
	}
	row, err := s.store.FindOne(ctx, table, scope(owner, id))
	if err != nil || row == nil {
		return Project{}, ErrForbidden
	}
	return decode(row)
}

func (s *Service) Update(ctx context.Context, owner, id string, input UpdateInput) (Project, error) {
	if !uuid.Valid(owner) || !uuid.Valid(id) {
		return Project{}, ErrForbidden
	}
	var project Project
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		condition := scope(owner, id)
		lock, err := tx.UpdateMany(ctx, table, condition, database.Record{"id": id})
		if err != nil {
			return err
		}
		if lock.Affected != 1 {
			return ErrForbidden
		}
		data, err := input.values()
		if err != nil {
			return err
		}
		row, err := tx.FindOne(ctx, table, condition)
		if err != nil {
			return err
		}
		if row == nil {
			return ErrForbidden
		}
		if input.Settings != nil {
			merged, err := mergeBag(row["settings"], input.Settings)
			if err != nil {
				return err
			}
			data["settings"] = merged
		}
		if input.EnvVars != nil {
			merged, err := mergeBag(row["envVars"], input.EnvVars)
			if err != nil {
				return err
			}
			data["envVars"] = merged
		}
		data["updatedAt"] = s.clock().UTC()
		updated, err := tx.UpdateByID(ctx, table, id, data)
		if err != nil {
			return err
		}
		project, err = decode(updated.Data)
		return err
	})
	return project, err
}

func (s *Service) Delete(ctx context.Context, owner, id string) error {
	if !uuid.Valid(owner) || !uuid.Valid(id) {
		return ErrForbidden
	}
	removed, err := s.store.DeleteMany(ctx, table, scope(owner, id))
	if err != nil {
		return err
	}
	if removed.Affected != 1 {
		return ErrForbidden
	}
	return nil
}

func (input UpdateInput) values() (database.Record, error) {
	result := make(database.Record)
	if input.Name.Set {
		if input.Name.Value == nil || strings.TrimSpace(*input.Name.Value) == "" {
			return nil, ErrInput
		}
		result["name"] = *input.Name.Value
	}
	if input.Type.Set {
		if input.Type.Value == nil || !input.Type.Value.Valid() {
			return nil, ErrType
		}
		result["projectType"] = string(*input.Type.Value)
	}
	if input.SandboxStatus.Set {
		statuses := []string{"creating", "queued", "running", "sleeping", "stopped"}
		if input.SandboxStatus.Value == nil || !slices.Contains(statuses, *input.SandboxStatus.Value) {
			return nil, ErrInput
		}
		result["sandboxStatus"] = *input.SandboxStatus.Value
	}
	for key, field := range map[string]Optional[*string]{
		"framework": input.Framework, "templateSlug": input.TemplateSlug, "sandboxId": input.SandboxID,
	} {
		if field.Set {
			result[key] = field.Value
		}
	}
	if input.Packages.Set {
		if input.Packages.Value == nil {
			return nil, ErrInput
		}
		encoded, err := json.Marshal(input.Packages.Value)
		if err != nil {
			return nil, ErrInput
		}
		result["packages"] = string(encoded)
	}
	if input.BrandingSpec.Set {
		encoded, err := resourcewire.JSONText(input.BrandingSpec.Value, input.BrandingSpec.Value == nil)
		if err != nil {
			return nil, ErrInput
		}
		result["brandingSpec"] = encoded
	}
	return result, nil
}

func mergeBag[T any](stored any, patch map[string]T) (string, error) {
	bag, _ := resourcewire.DecodeJSON[map[string]T](stored)
	if bag == nil {
		bag = make(map[string]T)
	}
	maps.Copy(bag, patch)
	encoded, err := json.Marshal(bag)
	return string(encoded), err
}

func scope(owner, id string) []database.Condition {
	return []database.Condition{equal("userId", owner), equal("id", id)}
}

func equal(field, value string) database.Condition {
	return database.Condition{Field: field, Operator: database.Equal, Value: value}
}

func decode(row database.Record) (Project, error) {
	result := Project{ID: resourcewire.ID(row["id"]), UserID: resourcewire.ID(row["userId"]),
		CreatedAt: resourcewire.Time(row["createdAt"]), UpdatedAt: resourcewire.Time(row["updatedAt"]),
		Framework: resourcewire.OptionalString(row["framework"]), TemplateSlug: resourcewire.OptionalString(row["templateSlug"]),
		ProductionRegion: resourcewire.OptionalString(row["productionRegion"]), SandboxID: resourcewire.OptionalString(row["sandboxId"]),
		LastActiveAt: resourcewire.OptionalTime(row["lastActiveAt"])}
	result.Name, _ = row["name"].(string)
	result.Slug, _ = row["slug"].(string)
	result.SandboxStatus, _ = row["sandboxStatus"].(string)
	kind, _ := row["projectType"].(string)
	result.Type = Type(kind)
	if result.ID == "" || result.UserID == "" || result.CreatedAt == "" || result.UpdatedAt == "" {
		return Project{}, errors.New("project: invalid stored record")
	}
	var err error
	if result.Packages, err = resourcewire.DecodeJSON[[]string](row["packages"]); err != nil {
		return Project{}, err
	}
	if result.BrandingSpec, err = resourcewire.DecodeJSON[map[string]json.RawMessage](row["brandingSpec"]); err != nil {
		return Project{}, err
	}
	// Older rows can contain malformed settings or a non-object value. Keep
	// reads usable and let the next valid patch restore the object shape.
	result.EnvVars, _ = resourcewire.DecodeJSON[map[string]string](row["envVars"])
	result.Settings, _ = resourcewire.DecodeJSON[map[string]json.RawMessage](row["settings"])
	if result.EnvVars == nil {
		result.EnvVars = map[string]string{}
	}
	if result.Settings == nil {
		result.Settings = map[string]json.RawMessage{}
	}
	return result, nil
}
