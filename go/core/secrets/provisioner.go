package secrets

import (
	"context"
	"errors"
	"fmt"
	"strings"
)

var ErrProvisioner = errors.New("secrets: invalid service provisioner")

// Health describes a service check. Providers supply diagnostics suitable for configuration reports.
type Health struct {
	Service   string         `json:"service"`
	Healthy   bool           `json:"healthy"`
	LatencyMS *int64         `json:"latencyMs,omitempty"`
	Error     string         `json:"error,omitempty"`
	Details   map[string]any `json:"details,omitempty"`
}

type ProvisionerOptions struct {
	NonInteractive  bool
	SecretsProvider Provider
	Sandbox         bool
}

// ProvisionerResult keeps provisioned values available to the caller without serializing them.
type ProvisionerResult struct {
	Success bool              `json:"success"`
	Secrets map[string]string `json:"-"`
	Error   string            `json:"error,omitempty"`
	Message string            `json:"message,omitempty"`
}

func (r ProvisionerResult) String() string {
	return fmt.Sprintf("provisioning success=%t, credentials=%d", r.Success, len(r.Secrets))
}

func (r ProvisionerResult) GoString() string { return r.String() }

type PackageSecrets struct {
	Package string       `json:"package"`
	Secrets []Definition `json:"secrets"`
}

// Provisioner describes an explicitly invoked service setup operation.
type Provisioner interface {
	Service() string
	DisplayName() string
	Secrets() []Definition
	IsConfigured(context.Context) (bool, error)
	Setup(context.Context, ProvisionerOptions) (ProvisionerResult, error)
	Validate(context.Context) (Health, error)
	SetupInstructions() string
}

type registeredProvisioner struct {
	provider Provisioner
	keys     map[string]struct{}
}

// RegisterProvisioner adds or replaces one application's named configuration provider.
func (s *Service) RegisterProvisioner(provisioner Provisioner) (err error) {
	defer func() {
		if recover() != nil {
			err = ErrProvisioner
		}
	}()
	if provisioner == nil {
		return ErrProvisioner
	}
	name := provisioner.Service()
	if name == "" || strings.TrimSpace(name) != name || provisioner.DisplayName() == "" {
		return ErrProvisioner
	}
	entry := registeredProvisioner{provider: provisioner, keys: make(map[string]struct{})}
	for _, definition := range provisioner.Secrets() {
		if !ValidKey(definition.Key) {
			return ErrInvalidName
		}
		entry.keys[definition.Key] = struct{}{}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.provisioners == nil {
		s.provisioners = make(map[string]registeredProvisioner)
	}
	if _, found := s.provisioners[name]; !found {
		s.provisionerOrder = append(s.provisionerOrder, name)
	}
	s.provisioners[name] = entry
	return nil
}

func (s *Service) Provisioner(name string) (Provisioner, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	entry, found := s.provisioners[name]
	return entry.provider, found
}

func (s *Service) Provisioners() []Provisioner {
	s.mu.RLock()
	defer s.mu.RUnlock()
	result := make([]Provisioner, 0, len(s.provisionerOrder))
	for _, name := range s.provisionerOrder {
		result = append(result, s.provisioners[name].provider)
	}
	return result
}

func (s *Service) ProvisionerForSecret(key string) (Provisioner, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	for _, name := range s.provisionerOrder {
		entry := s.provisioners[name]
		if _, found := entry.keys[key]; found {
			return entry.provider, true
		}
	}
	return nil, false
}
