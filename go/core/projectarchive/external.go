package projectarchive

import (
	"context"
	"encoding/json"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

type ExternalRecord struct {
	Kind   string                 `json:"kind"`
	ID     string                 `json:"id"`
	Part   string                 `json:"part,omitempty"`
	Detail map[string]DetailValue `json:"detail,omitempty"`
}

// DetailValue is a JSON scalar used by an external-state provider's restore record.
// Its zero value is JSON null.
type DetailValue struct{ value any }

func DetailString(value string) DetailValue  { return DetailValue{value} }
func DetailNumber(value float64) DetailValue { return DetailValue{value} }
func DetailBoolean(value bool) DetailValue   { return DetailValue{value} }
func (v DetailValue) StringValue() (string, bool) {
	value, ok := v.value.(string)
	return value, ok
}
func (v DetailValue) Number() (float64, bool) {
	value, ok := v.value.(float64)
	return value, ok
}
func (v DetailValue) Boolean() (bool, bool) {
	value, ok := v.value.(bool)
	return value, ok
}
func (v DetailValue) IsNull() bool                 { return v.value == nil }
func (v DetailValue) MarshalJSON() ([]byte, error) { return json.Marshal(v.value) }
func (v *DetailValue) UnmarshalJSON(data []byte) error {
	var value any
	if err := json.Unmarshal(data, &value); err != nil {
		return ErrInput
	}
	switch value.(type) {
	case nil, string, bool, float64:
		v.value = value
		return nil
	default:
		return ErrInput
	}
}

type ExternalCapture struct {
	Parts   []Part
	Records []ExternalRecord
}

type ExternalCaptureInput struct {
	ProjectID string
	WorkDir   string
}

type ExternalRestoreInput struct {
	ProjectID string
	Records   []ExternalRecord
	PartPath  func(artifactPath string) (string, error)
}

// ExternalStateProvider captures an entire provider kind or returns an error.
type ExternalStateProvider interface {
	Kind() string
	Capture(context.Context, ExternalCaptureInput) (ExternalCapture, error)
	Restore(context.Context, ExternalRestoreInput) error
}

func SetExternalStateProvider(registry *bond.Registry, provider ExternalStateProvider) error {
	if registry == nil || provider == nil {
		return ErrInput
	}
	return bond.ReplaceNamed(registry, ExternalStateCategory, provider.Kind(), provider)
}

func GetExternalStateProviders(registry *bond.Registry) (map[string]ExternalStateProvider, error) {
	if registry == nil {
		return map[string]ExternalStateProvider{}, nil
	}
	return bond.Named[ExternalStateProvider](registry, ExternalStateCategory)
}

func GetExternalStateProvider(registry *bond.Registry, kind string) (ExternalStateProvider, bool) {
	if registry == nil {
		return nil, false
	}
	return bond.GetNamed[ExternalStateProvider](registry, ExternalStateCategory, kind)
}

func HasExternalStateProviders(registry *bond.Registry) bool {
	providers, _ := GetExternalStateProviders(registry)
	return len(providers) != 0
}
