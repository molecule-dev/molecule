// Package secrets defines app-scoped secret providers and value-free reports.
package secrets

import (
	"context"
	"errors"
	"os"
	"regexp"
	"slices"
	"strings"
	"sync"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "secrets"

var (
	ErrInvalidName = errors.New("secrets: invalid environment variable name")
	ErrDenied      = errors.New("secrets: provider denied access")
	keyPattern     = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)
)

// Provider omits unavailable values from GetMany and reports backing service failures.
type Provider interface {
	Name() string
	Get(context.Context, string) (string, bool, error)
	GetMany(context.Context, []string) (map[string]string, error)
	Available(context.Context) bool
}

type Mutable interface {
	Provider
	Set(context.Context, string, string) error
	Delete(context.Context, string) error
}

type Synchronizer interface {
	SyncToEnv(context.Context, []string) error
}

type Definition struct {
	Key         string  `json:"key"`
	Description string  `json:"description"`
	Required    *bool   `json:"required,omitempty"`
	HelpURL     string  `json:"helpUrl,omitempty"`
	Pattern     string  `json:"pattern,omitempty"`
	Example     string  `json:"example,omitempty"`
	Default     *string `json:"default,omitempty"`
}

func (d Definition) required() bool { return d.Required == nil || *d.Required }

func ValidKey(key string) bool { return keyPattern.MatchString(key) }

// Service uses a caller-owned bond registry and declarations.
type Service struct {
	bonds            *bond.Registry
	mu               sync.RWMutex
	definitions      map[string]Definition
	provisioners     map[string]registeredProvisioner
	provisionerOrder []string
}

func New(registry *bond.Registry) *Service {
	return &Service{bonds: registry, definitions: make(map[string]Definition)}
}

// NewWithCommonDefinitions includes the generic application variables used by Molecule scaffolds.
func NewWithCommonDefinitions(registry *bond.Registry) *Service {
	service := New(registry)
	for _, definition := range CommonDefinitions() {
		service.definitions[definition.Key] = definition
	}
	return service
}

func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

func GetProvider(registry *bond.Registry) (Provider, bool) {
	return bond.GetSingleton[Provider](registry, Category)
}

func HasProvider(registry *bond.Registry) bool {
	_, found := GetProvider(registry)
	return found
}

func (s *Service) Provider() (Provider, bool) {
	return GetProvider(s.bonds)
}

// CommonDefinitions describes application-wide settings without reading their values.
func CommonDefinitions() []Definition {
	development, port, optional := "development", "3000", false
	return []Definition{
		{Key: "JWT_PRIVATE_KEY", Description: "RSA private key in PEM format for signing JWTs."},
		{Key: "JWT_PUBLIC_KEY", Description: "RSA public key in PEM format for verifying JWTs."},
		{Key: "NODE_ENV", Description: "Node.js environment", Default: &development, Example: "production"},
		{Key: "PORT", Description: "Server port", Default: &port, Example: "3000"},
		{Key: "APP_URL", Description: "Public URL of the application", Required: &optional, Example: "https://myapp.com"},
	}
}

func (s *Service) Get(ctx context.Context, key string) (string, bool, error) {
	if !ValidKey(key) {
		return "", false, ErrInvalidName
	}
	if err := ctx.Err(); err != nil {
		return "", false, err
	}
	if provider, ok := s.Provider(); ok {
		return provider.Get(ctx, key)
	}
	value, ok := os.LookupEnv(key)
	return value, ok, nil
}

func (s *Service) GetMany(ctx context.Context, keys []string) (map[string]string, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	for _, key := range keys {
		if !ValidKey(key) {
			return nil, ErrInvalidName
		}
	}
	if provider, ok := s.Provider(); ok {
		return provider.GetMany(ctx, keys)
	}
	return Environment(keys), nil
}

func (s *Service) GetRequired(ctx context.Context, key string) (string, error) {
	value, _, err := s.Get(ctx, key)
	if err == nil && value == "" {
		err = s.NotConfigured(key, "")
	}
	return value, err
}

func Environment(keys []string) map[string]string {
	result := make(map[string]string, len(keys))
	for _, key := range keys {
		if value, ok := os.LookupEnv(key); ok {
			result[key] = value
		}
	}
	return result
}

func (s *Service) Register(definitions ...Definition) error {
	for _, d := range definitions {
		if !ValidKey(d.Key) {
			return ErrInvalidName
		}
		if d.Pattern != "" {
			if _, err := regexp.Compile(d.Pattern); err != nil {
				return errors.New("secrets: invalid validation pattern for " + d.Key)
			}
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.definitions == nil {
		s.definitions = make(map[string]Definition)
	}
	for _, d := range definitions {
		s.definitions[d.Key] = cloneDefinition(d)
	}
	return nil
}

func cloneDefinition(d Definition) Definition {
	if d.Default != nil {
		value := *d.Default
		d.Default = &value
	}
	if d.Required != nil {
		value := *d.Required
		d.Required = &value
	}
	return d
}

func (s *Service) Definitions(keys []string) []Definition {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if keys == nil {
		keys = make([]string, 0, len(s.definitions))
		for key := range s.definitions {
			keys = append(keys, key)
		}
		slices.Sort(keys)
	}
	result := make([]Definition, 0, len(keys))
	for _, key := range keys {
		if d, ok := s.definitions[key]; ok {
			result = append(result, cloneDefinition(d))
		}
	}
	return result
}

// SyncToEnv explicitly publishes resolved values into the process environment.
// Calling with nil keys resolves the declarations registered on this service.
func (s *Service) SyncToEnv(ctx context.Context, keys []string) error {
	if keys == nil {
		for _, d := range s.Definitions(nil) {
			keys = append(keys, d.Key)
		}
	}
	provider, ok := s.Provider()
	if !ok || len(keys) == 0 {
		return nil
	}
	for _, key := range keys {
		if !ValidKey(key) {
			return ErrInvalidName
		}
	}
	if syncer, ok := provider.(Synchronizer); ok {
		return syncer.SyncToEnv(ctx, keys)
	}
	values, err := provider.GetMany(ctx, keys)
	if err != nil {
		return err
	}
	return WriteEnvironment(keys, values)
}

// WriteEnvironment validates every selected value before changing the process.
func WriteEnvironment(keys []string, values map[string]string) error {
	for _, key := range keys {
		if !ValidKey(key) {
			return ErrInvalidName
		}
		if strings.ContainsRune(values[key], 0) {
			return errors.New("secrets: invalid environment value")
		}
	}
	for _, key := range keys {
		if value, ok := values[key]; ok {
			if err := os.Setenv(key, value); err != nil {
				return errors.New("secrets: could not update process environment")
			}
		}
	}
	return nil
}
