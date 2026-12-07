// Package aimodels provides the synchronized model definition catalog.
package aimodels

import (
	_ "embed"
	"encoding/json"
)

//go:embed catalog.json
var catalog []byte

// Catalog returns independent copies of model definitions with all original
// fields, including runtime-specific capability and pricing metadata.
func Catalog() ([]json.RawMessage, error) {
	var models []json.RawMessage
	err := json.Unmarshal(catalog, &models)
	return models, err
}
