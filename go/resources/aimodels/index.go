package aimodels

import (
	"bytes"
	"encoding/json"
	"errors"
	"slices"
	"sync"
	"time"
)

var ErrCatalog = errors.New("AI model catalog: invalid definition")

type ListModelsResponse struct {
	Models   []json.RawMessage  `json:"models"`
	Defaults *ModeModelDefaults `json:"defaults,omitempty"`
}

type definition struct {
	model Model
	raw   json.RawMessage
}

// Index provides immutable lookups over model definitions and their wire data.
type Index struct {
	definitions []definition
	ids         map[string]int
}

var defaultIndex = sync.OnceValues(func() (*Index, error) {
	entries, err := Catalog()
	if err != nil {
		return nil, err
	}
	return NewIndex(entries)
})

// DefaultIndex loads the synchronized catalog once.
func DefaultIndex() (*Index, error) { return defaultIndex() }

func NewIndex(entries []json.RawMessage) (*Index, error) {
	index := &Index{definitions: make([]definition, 0, len(entries)), ids: make(map[string]int, len(entries))}
	for _, raw := range entries {
		var model Model
		if err := json.Unmarshal(raw, &model); err != nil || model.ID == "" || model.Provider == "" {
			return nil, ErrCatalog
		}
		if _, exists := index.ids[model.ID]; exists {
			return nil, ErrCatalog
		}
		index.ids[model.ID] = len(index.definitions)
		index.definitions = append(index.definitions, definition{model: model, raw: bytes.Clone(raw)})
	}
	return index, nil
}

func (index *Index) GetModel(id string) (Model, bool) {
	i, exists := index.ids[id]
	if !exists {
		return Model{}, false
	}
	var model Model
	if err := json.Unmarshal(index.definitions[i].raw, &model); err != nil {
		return Model{}, false
	}
	return model, true
}

// RawModel returns the entire wire definition, including capability metadata.
func (index *Index) RawModel(id string) (json.RawMessage, bool) {
	i, found := index.ids[id]
	if !found {
		return nil, false
	}
	return bytes.Clone(index.definitions[i].raw), true
}

func (index *Index) ModelIDs() []string {
	ids := make([]string, 0, len(index.definitions))
	for _, entry := range index.definitions {
		if entry.model.Selectable() {
			ids = append(ids, entry.model.ID)
		}
	}
	return ids
}

func (index *Index) ResolveSelectableID(id string) (string, bool) {
	for range len(index.definitions) {
		i, loaded := index.ids[id]
		if !loaded {
			break
		}
		model := index.definitions[i].model
		if model.Selectable() {
			return model.ID, true
		}
		if model.SupersededBy == "" {
			break
		}
		id = model.SupersededBy
	}
	return "", false
}

func (index *Index) ModelsByProvider(provider string) []json.RawMessage {
	models := []json.RawMessage{}
	for _, entry := range index.definitions {
		if entry.model.Provider == provider {
			models = append(models, bytes.Clone(entry.raw))
		}
	}
	return models
}

func (index *Index) selectableDefinitions(providers []string) []definition {
	models := make([]definition, 0)
	for _, entry := range index.definitions {
		if entry.model.Selectable() && slices.Contains(providers, entry.model.Provider) {
			models = append(models, entry)
		}
	}
	return models
}

// SelectableModels returns the published definitions for active provider models.
func (index *Index) SelectableModels(providers []string) []json.RawMessage {
	entries := index.selectableDefinitions(providers)
	models := make([]json.RawMessage, 0, len(entries))
	for _, entry := range entries {
		models = append(models, bytes.Clone(entry.raw))
	}
	return models
}

// Available projects the current rates and only exposes active provider models.
func (index *Index) Available(providers []string, at time.Time) ([]json.RawMessage, error) {
	entries := index.selectableDefinitions(providers)
	models := make([]json.RawMessage, 0, len(entries))
	for _, entry := range entries {
		raw, err := withEffectivePricing(entry, at)
		if err != nil {
			return nil, err
		}
		models = append(models, raw)
	}
	return models, nil
}

// WithEffectivePricing applies the currently effective pricing to a wire
// definition and retains its model metadata.
func WithEffectivePricing(raw json.RawMessage, at time.Time) (json.RawMessage, error) {
	var model Model
	if err := json.Unmarshal(raw, &model); err != nil || model.ID == "" || model.Provider == "" {
		return nil, ErrCatalog
	}
	return withEffectivePricing(definition{model: model, raw: raw}, at)
}

func withEffectivePricing(entry definition, at time.Time) (json.RawMessage, error) {
	model := entry.model
	if model.Scheduled == nil {
		return bytes.Clone(entry.raw), nil
	}
	var full map[string]json.RawMessage
	if err := json.Unmarshal(entry.raw, &full); err != nil {
		return nil, ErrCatalog
	}
	// Keep every unrelated catalog field, including provider-specific fields.
	// A scheduled card can also carry documentation fields that aren't metered.
	var schedule map[string]json.RawMessage
	if err := json.Unmarshal(full["scheduledPricing"], &schedule); err != nil {
		return nil, ErrCatalog
	}
	delete(full, "scheduledPricing")
	if model.scheduleApplies(at) {
		for _, key := range []string{"inputPricePerMTok", "outputPricePerMTok", "cacheReadPricePerMTok", "cacheWritePricePerMTok"} {
			if field, present := schedule[key]; present {
				full[key] = field
			} else {
				delete(full, key)
			}
		}
		for _, key := range []string{"peakPricing", "longContextPricing"} {
			if field, present := schedule[key]; present && !bytes.Equal(field, []byte("null")) {
				full[key] = field
			}
		}
	}
	return json.Marshal(full)
}
