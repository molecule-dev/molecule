// Package template stores versioned, owner-scoped resource snapshots.
package template

import (
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"unicode/utf16"

	"github.com/molecule-dev/molecule/go/internal/resourcewire"
)

const Category = "resource.template"
const LockTable = "resource_template_locks"

var (
	ErrConflict  = errors.New("template: resource type and slug already exist")
	ErrForbidden = errors.New("template: creator permission required")
	ErrNotFound  = errors.New("template: not found")
	namePattern  = regexp.MustCompile(`^[a-zA-Z_][a-zA-Z0-9_]*$`)
	slugPattern  = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]*$`)
)

type Variable struct {
	Name         string          `json:"name"`
	DefaultValue json.RawMessage `json:"defaultValue,omitempty"`
	Required     *bool           `json:"required,omitempty"`
	Description  *string         `json:"description,omitempty"`
}

type Template struct {
	ID           string          `json:"id"`
	ResourceType string          `json:"resourceType"`
	Slug         string          `json:"slug"`
	Name         string          `json:"name"`
	Description  *string         `json:"description"`
	Snapshot     json.RawMessage `json:"snapshot"`
	Variables    []Variable      `json:"variables"`
	Tags         []string        `json:"tags"`
	Version      int64           `json:"version"`
	Public       bool            `json:"isPublic"`
	CreatedBy    *string         `json:"createdBy"`
	CreatedAt    string          `json:"createdAt"`
	UpdatedAt    string          `json:"updatedAt"`
}

type CreateInput struct {
	ResourceType string          `json:"resourceType"`
	Slug         string          `json:"slug"`
	Name         string          `json:"name"`
	Description  *string         `json:"description"`
	Snapshot     json.RawMessage `json:"snapshot"`
	Variables    []Variable      `json:"variables"`
	Tags         []string        `json:"tags"`
	Public       bool            `json:"isPublic"`
}

type UpdateInput struct {
	Name        resourcewire.Optional[string]     `json:"name"`
	Description resourcewire.Optional[*string]    `json:"description"`
	Snapshot    json.RawMessage                   `json:"snapshot"`
	Variables   resourcewire.Optional[[]Variable] `json:"variables"`
	Tags        resourcewire.Optional[[]string]   `json:"tags"`
	Public      *bool                             `json:"isPublic"`
}

type Query struct {
	ViewerID, ResourceType, CreatedBy string
	Tags                              []string
	PublicOnly                        bool
	Limit, Offset                     int64
}

type Page struct {
	Data   []Template `json:"data"`
	Total  int        `json:"total"`
	Limit  int64      `json:"limit"`
	Offset int64      `json:"offset"`
}

// Values accepts only JSON strings, numbers, booleans and null.
type Values map[string]json.RawMessage

type Instance struct {
	Payload           any      `json:"payload"`
	ResolvedVariables Values   `json:"resolvedVariables"`
	MissingVariables  []string `json:"missingVariables"`
}

type InvalidInput struct{ Field string }

func (e *InvalidInput) Error() string { return e.Field + ": Invalid input" }

func validString(text string, min, max int) bool {
	length := len(utf16.Encode([]rune(text)))
	return length >= min && length <= max && !strings.ContainsRune(text, 0)
}

func validateFields(description *string, variables []Variable, tags []string) error {
	if description != nil && !validString(*description, 0, 2048) {
		return &InvalidInput{"description"}
	}
	for i, variable := range variables {
		if !namePattern.MatchString(variable.Name) || !validString(variable.Name, 1, 64) {
			return &InvalidInput{fmt.Sprintf("variables.%d.name", i)}
		}
		if variable.Description != nil && !validString(*variable.Description, 0, 512) {
			return &InvalidInput{fmt.Sprintf("variables.%d.description", i)}
		}
		if len(variable.DefaultValue) != 0 {
			if _, err := scalar(variable.DefaultValue); err != nil {
				return &InvalidInput{fmt.Sprintf("variables.%d.defaultValue", i)}
			}
		}
	}
	for i, tag := range tags {
		if !validString(tag, 1, 64) {
			return &InvalidInput{fmt.Sprintf("tags.%d", i)}
		}
	}
	return nil
}
