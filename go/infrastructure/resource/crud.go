package resource

import (
	"context"
	"errors"
	"maps"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/i18n"
	"github.com/molecule-dev/molecule/go/core/logger"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

// ValidateRecord validates and sanitizes values for one mutation. Return only
// the fields the operation is allowed to persist.
type ValidateRecord func(database.Record) (database.Record, []validation.Issue)

// CRUDConfig defines a resource's database mapping and mutation schemas.
type CRUDConfig struct {
	Name           string
	Table          string
	ValidateCreate ValidateRecord
	ValidateUpdate ValidateRecord
	Clock          func() time.Time
	Translator     i18n.Provider
	Logger         logger.Logger
}

// CRUD builds the base resource responses over an app's bonded store.
// Routes are responsible for authentication and resource authorization.
type CRUD struct {
	store  database.DataStore
	config CRUDConfig
}

// NewCRUD binds base resource operations to explicit create and update schemas.
func NewCRUD(store database.DataStore, config CRUDConfig) (*CRUD, error) {
	if store == nil || strings.TrimSpace(config.Name) == "" || strings.TrimSpace(config.Table) == "" || config.ValidateCreate == nil || config.ValidateUpdate == nil {
		return nil, errors.New("resource: a name, table, store and mutation validators are required")
	}
	if config.Clock == nil {
		config.Clock = time.Now
	}
	return &CRUD{store: store, config: config}, nil
}

// Create validates and inserts a resource. An empty explicit ID generates a UUID.
func (c *CRUD) Create(ctx context.Context, id string, input database.Record) Response {
	if id == "" {
		id = uuid.New()
	}
	now := c.config.Clock().UTC().Truncate(time.Millisecond)
	metadata := database.Record{"id": id, "createdAt": resourcewire.Time(now), "updatedAt": resourcewire.Time(now)}
	props, issues := mutationProps(input, metadata, c.config.ValidateCreate)
	if len(issues) != 0 {
		return c.validationFailure(issues)
	}
	stored := maps.Clone(props)
	stored["createdAt"], stored["updatedAt"] = now, now
	result, err := c.store.Create(ctx, c.config.Table, stored)
	if err != nil || result.Affected == 0 {
		c.logError(ctx, "resource create failed", err)
		return c.failure(mutationStatus(err), "unableToCreate", "Unable to create {{name}}.")
	}
	return propsResponse(http.StatusCreated, props)
}

// Read returns a matching row held by an authorizer or reads it by ID.
func (c *CRUD) Read(ctx context.Context, id string, authorized database.Record) Response {
	if id == "" {
		return c.failure(http.StatusNotFound, "notFound", "Not found.")
	}
	row := authorized
	if resourcewire.ID(row["id"]) != id {
		var err error
		row, err = c.store.FindByID(ctx, c.config.Table, id)
		if err != nil {
			c.logError(ctx, "resource read failed", err)
		}
		if err != nil || resourcewire.ID(row["id"]) != id {
			return c.failure(http.StatusNotFound, "notFound", "Not found.")
		}
	}
	return propsResponse(http.StatusOK, formatProps(row))
}

// Update validates a patch. The route ID and original creation time are immutable.
func (c *CRUD) Update(ctx context.Context, id string, patch database.Record) Response {
	now := c.config.Clock().UTC().Truncate(time.Millisecond)
	metadata := database.Record{"updatedAt": resourcewire.Time(now)}
	input := maps.Clone(patch)
	delete(input, "id")
	delete(input, "createdAt")
	props, issues := mutationProps(input, metadata, c.config.ValidateUpdate)
	if len(issues) != 0 {
		return c.validationFailure(issues)
	}
	delete(props, "id")
	delete(props, "createdAt")
	stored := maps.Clone(props)
	stored["updatedAt"] = now
	result, err := c.store.UpdateByID(ctx, c.config.Table, id, stored)
	if err != nil || result.Affected == 0 {
		c.logError(ctx, "resource update failed", err)
		return c.failure(mutationStatus(err), "unableToUpdate", "Unable to update {{name}}.")
	}
	return propsResponse(http.StatusOK, props)
}

// Delete removes a resource and returns its ID in the standard response envelope.
func (c *CRUD) Delete(ctx context.Context, id string) Response {
	result, err := c.store.DeleteByID(ctx, c.config.Table, id)
	if err != nil {
		c.logError(ctx, "resource delete failed", err)
		return c.failure(mutationStatus(err), "unableToDelete", "Unable to delete {{name}}.")
	}
	if result.Affected == 0 {
		return c.failure(http.StatusNotFound, "notFound", "Not found.")
	}
	return propsResponse(http.StatusOK, database.Record{"id": id})
}

func (c *CRUD) logError(ctx context.Context, message string, err error) {
	if c.config.Logger == nil {
		return
	}
	fields := []logger.Field{{Key: "resource", Value: c.config.Name}, {Key: "table", Value: c.config.Table}}
	if err != nil {
		fields = append(fields, logger.Field{Key: "error", Value: err.Error()})
	}
	c.config.Logger.Log(ctx, logger.Error, message, fields...)
}

func mutationProps(input, metadata database.Record, validate ValidateRecord) (database.Record, []validation.Issue) {
	values := make(database.Record, len(input)+len(metadata))
	maps.Copy(values, input)
	maps.Copy(values, metadata)
	props, issues := validate(values)
	if len(issues) != 0 {
		return nil, issues
	}
	values = make(database.Record, len(props)+len(metadata))
	maps.Copy(values, props)
	maps.Copy(values, metadata)
	return values, nil
}

func (c *CRUD) validationFailure(issues []validation.Issue) Response {
	issues = slices.Clone(issues)
	for index := range issues {
		issues[index].Field = c.config.Name + "." + issues[index].Field
	}
	return Response{StatusCode: http.StatusBadRequest, Body: httpmiddleware.ErrorBody{Error: "Error: " + (&validation.IssuesError{Issues: issues}).Error(), ErrorKey: "resource.error.unknownError"}}
}

func (c *CRUD) failure(status int, kind, fallback string) Response {
	key := "resource.error." + kind
	message := i18n.Translate(c.config.Translator, key, map[string]any{"name": c.config.Name}, i18n.Options{Fallback: fallback})
	return Response{StatusCode: status, Body: httpmiddleware.ErrorBody{Error: message, ErrorKey: key}}
}

func mutationStatus(err error) int {
	var tagged interface{ StatusCode() int }
	if errors.As(err, &tagged) {
		if status := tagged.StatusCode(); status >= 400 && status <= 599 {
			return status
		}
	}
	return http.StatusBadRequest
}

func propsResponse(status int, props database.Record) Response {
	return Response{StatusCode: status, Body: map[string]database.Record{"props": props}}
}

func formatProps(row database.Record) database.Record {
	props := maps.Clone(row)
	props["id"] = resourcewire.ID(row["id"])
	for _, field := range []string{"createdAt", "updatedAt"} {
		if value := resourcewire.Time(row[field]); value != "" {
			props[field] = value
		}
	}
	return props
}
