package sprites

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"net/url"
	"slices"
	"strings"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

// ServiceSpec defines a managed background service inside a Fly Sprite.
type ServiceSpec struct {
	Name     string            `json:"name"`
	Cmd      string            `json:"cmd"`
	Args     []string          `json:"args,omitempty"`
	Dir      string            `json:"dir,omitempty"`
	Env      map[string]string `json:"env,omitempty"`
	Needs    []string          `json:"needs,omitempty"`
	HTTPPort *int              `json:"http_port,omitempty"`
}

// ServiceManager is implemented by Sprite sandboxes that manage persistent background services.
type ServiceManager interface {
	EnsureService(ctx context.Context, spec ServiceSpec) error
	GetService(ctx context.Context, name string) (*ServiceSpec, error)
}

var _ ServiceManager = (*sandbox)(nil)

func sameServiceSpec(actual *ServiceSpec, desired ServiceSpec) bool {
	if actual == nil {
		return false
	}
	if actual.Cmd != desired.Cmd || actual.Dir != desired.Dir {
		return false
	}
	if !slices.Equal(actual.Args, desired.Args) {
		return false
	}
	if (actual.HTTPPort == nil) != (desired.HTTPPort == nil) {
		return false
	}
	if actual.HTTPPort != nil && *actual.HTTPPort != *desired.HTTPPort {
		return false
	}
	if len(actual.Env) == 0 && len(desired.Env) == 0 {
		return true
	}
	return maps.Equal(actual.Env, desired.Env)
}

// GetService fetches a Sprite service definition, returning (nil, nil) if absent.
func (s *sandbox) GetService(ctx context.Context, name string) (*ServiceSpec, error) {
	if strings.TrimSpace(name) == "" || strings.ContainsAny(name, "/\x00\r\n") {
		return nil, codesandbox.ErrInput
	}
	var spec ServiceSpec
	err := s.provider.request(ctx, http.MethodGet, s.path()+"/services/"+url.PathEscape(name), nil, nil, &spec)
	if errors.Is(err, codesandbox.ErrNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &spec, nil
}

// EnsureService reconciles a managed Sprite service, stopping + deleting + recreating it
// whenever its definition differs (avoiding the Sprites running-PUT silent-ignore trap)
// and reading back to confirm the definition took effect.
func (s *sandbox) EnsureService(ctx context.Context, spec ServiceSpec) error {
	if strings.TrimSpace(spec.Name) == "" || strings.ContainsAny(spec.Name, "/\x00\r\n") || strings.TrimSpace(spec.Cmd) == "" {
		return codesandbox.ErrInput
	}
	if spec.HTTPPort != nil && (*spec.HTTPPort < 1 || *spec.HTTPPort > 65535) {
		return codesandbox.ErrInput
	}
	if !validEnvironment(spec.Env) {
		return codesandbox.ErrInput
	}

	existing, err := s.GetService(ctx, spec.Name)
	if err != nil {
		return err
	}
	if existing != nil && sameServiceSpec(existing, spec) {
		return nil
	}

	svcPath := s.path() + "/services/" + url.PathEscape(spec.Name)
	if existing != nil {
		// Tolerate stopping an already-stopped service (404/409).
		_, stopErr := s.provider.send(ctx, http.MethodPost, svcPath+"/stop", "", nil, nil)
		if stopErr != nil && !errors.Is(stopErr, codesandbox.ErrNotFound) {
			var upstream *vendorwire.Failure
			if !errors.As(stopErr, &upstream) || upstream.Status != http.StatusConflict {
				// Best-effort stop matches TS: tolerate non-running service errors.
				_ = stopErr
			}
		}
		if _, delErr := s.provider.send(ctx, http.MethodDelete, svcPath, "", nil, nil); delErr != nil && !errors.Is(delErr, codesandbox.ErrNotFound) {
			return delErr
		}
	}

	payload := map[string]any{"cmd": spec.Cmd}
	if spec.Args != nil {
		payload["args"] = spec.Args
	}
	if spec.Dir != "" {
		payload["dir"] = spec.Dir
	}
	if len(spec.Env) > 0 {
		payload["env"] = spec.Env
	}
	if len(spec.Needs) > 0 {
		payload["needs"] = spec.Needs
	}
	if spec.HTTPPort != nil {
		payload["http_port"] = *spec.HTTPPort
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return codesandbox.ErrInput
	}
	if _, err := s.provider.send(ctx, http.MethodPut, svcPath, "application/json", nil, body); err != nil {
		return err
	}

	// Read back to confirm the Sprite service definition actually took effect.
	verified, err := s.GetService(ctx, spec.Name)
	if err != nil {
		return err
	}
	if !sameServiceSpec(verified, spec) {
		return fmt.Errorf("%w: Sprite service %q update did not take effect", codesandbox.ErrOutput, spec.Name)
	}
	return nil
}
