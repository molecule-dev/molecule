package emailtemplates

import (
	"bytes"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"sync"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "email-templates"

var ErrInvalidTemplate = errors.New("email templates: a key, subject key and text key are required")

// Service owns overrides for one application and uses its bonded translator and mail transport.
type Service struct {
	bonds        *bond.Registry
	builtins     map[string]Template
	builtinOrder []string
	mu           sync.RWMutex
	overrides    map[string]Template
	order        []string
}

func New(registry *bond.Registry) (*Service, error) {
	var bundle struct{ Templates json.RawMessage }
	if err := json.Unmarshal(defaults, &bundle); err != nil {
		return nil, err
	}
	decoder := json.NewDecoder(bytes.NewReader(bundle.Templates))
	if token, err := decoder.Token(); err != nil || token != json.Delim('{') {
		return nil, errors.New("email templates: invalid embedded catalog")
	}
	service := &Service{bonds: registry, builtins: make(map[string]Template), overrides: make(map[string]Template)}
	for decoder.More() {
		key, err := decoder.Token()
		if err != nil {
			return nil, err
		}
		var template Template
		if err := decoder.Decode(&template); err != nil {
			return nil, err
		}
		if key != template.Key {
			return nil, errors.New("email templates: catalog key does not match its template")
		}
		service.builtinOrder = append(service.builtinOrder, template.Key)
		service.builtins[template.Key] = template
	}
	return service, nil
}

// Register installs a group of overrides atomically. Replacing an override preserves its list position.
func (s *Service) Register(templates ...Template) error {
	for _, template := range templates {
		if template.Key == "" || strings.TrimSpace(template.Key) != template.Key || template.SubjectKey == "" || template.TextKey == "" {
			return ErrInvalidTemplate
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, template := range templates {
		if _, found := s.overrides[template.Key]; !found {
			s.order = append(s.order, template.Key)
		}
		s.overrides[template.Key] = cloneTemplate(template)
	}
	return nil
}

func (s *Service) Get(key string) (Template, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	template, found := s.overrides[key]
	if !found {
		template, found = s.builtins[key]
	}
	return cloneTemplate(template), found
}

func (s *Service) List() []Template {
	s.mu.RLock()
	defer s.mu.RUnlock()
	result := make([]Template, 0, len(s.order)+len(s.builtinOrder))
	for _, key := range s.order {
		result = append(result, cloneTemplate(s.overrides[key]))
	}
	for _, key := range s.builtinOrder {
		if _, overridden := s.overrides[key]; !overridden {
			result = append(result, cloneTemplate(s.builtins[key]))
		}
	}
	return result
}

func (s *Service) Clear() {
	s.mu.Lock()
	defer s.mu.Unlock()
	clear(s.overrides)
	s.order = nil
}

func cloneTemplate(template Template) Template {
	template.Variables = slices.Clone(template.Variables)
	return template
}
