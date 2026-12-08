// Package modelhosting defines provider-independent model endpoints.
package modelhosting

import (
	"context"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "model-hosting"

var (
	ErrNoProvider  = errors.New("model hosting: provider is not configured")
	ErrSpec        = errors.New("model hosting: endpoint specification is invalid")
	ErrUnsupported = errors.New("model hosting: provider does not support the requested capability")
	ErrRemote      = errors.New("model hosting: provider request failed")
	ErrMissing     = errors.New("model hosting: endpoint is not found")
)

type AcceleratorKind string

const (
	CPU AcceleratorKind = "cpu"
	GPU AcceleratorKind = "gpu"
)

type Accelerator struct {
	Kind      AcceleratorKind `json:"kind"`
	MinVRAMGB float64         `json:"minVramGb,omitempty"`
	Model     string          `json:"model,omitempty"`
}

type Scaling struct {
	MinInstances       int `json:"minInstances"`
	MaxInstances       int `json:"maxInstances"`
	IdleTimeoutSeconds int `json:"idleTimeoutSeconds"`
	Concurrency        int `json:"concurrency,omitempty"`
}

type Access string

const (
	Private Access = "private"
	Public  Access = "public"
)

type Spec struct {
	Name       string
	Image      string
	Port       int
	HealthPath string
	Command    []string
	Env        map[string]string
	// SecretEnv is only passed to the provider's secret store or endpoint process.
	SecretEnv          map[string]string
	Accelerator        Accelerator
	CPU                float64
	MemoryMB           int64
	Region             string
	Scaling            Scaling
	Access             Access
	ServerEnforcesAuth bool
}

type Status string

const (
	Deploying    Status = "deploying"
	Ready        Status = "ready"
	ScaledToZero Status = "scaled-to-zero"
	Failed       Status = "failed"
	Removed      Status = "removed"
)

type Endpoint struct {
	ID          string      `json:"id"`
	Name        string      `json:"name"`
	Provider    string      `json:"provider"`
	URL         string      `json:"url"`
	Status      Status      `json:"status"`
	Region      string      `json:"region"`
	Accelerator Accelerator `json:"accelerator"`
	Scaling     Scaling     `json:"scaling"`
	CreatedAt   string      `json:"createdAt,omitempty"`
	Error       string      `json:"error,omitempty"`
}

type Capabilities struct {
	Accelerators     []string
	Regions          []string
	ScaleToZero      bool
	IdleTimeoutRange [2]int
	PlatformAuth     bool
	ColdStartHint    string
}

type DeployOptions struct {
	Progress func(string)
	Timeout  time.Duration
}

type Provider interface {
	Name() string
	Capabilities() Capabilities
	Deploy(context.Context, Spec, DeployOptions) (Endpoint, error)
	Get(context.Context, string) (*Endpoint, error)
	List(context.Context) ([]Endpoint, error)
	Scale(context.Context, string, Scaling) (Endpoint, error)
	Remove(context.Context, string) error
	AuthHeaders(context.Context, string) (http.Header, error)
}

type ExpectedLoad struct {
	RequestsPerDay   float64
	BusyMSPerRequest float64
}

type PriceBasis struct {
	Item       string
	UnitPrice  float64
	Unit       string
	Source     string
	VerifiedAt string
}

type CostEstimate struct {
	Currency string
	Monthly  float64
	Basis    []PriceBasis
}

type Estimator interface {
	Estimate(context.Context, Spec, ExpectedLoad) (CostEstimate, error)
}

var endpointName = regexp.MustCompile("^[a-z][a-z0-9-]{0,48}[a-z0-9]$")
var envName = regexp.MustCompile("^[A-Za-z_][A-Za-z0-9_]*$")

func ValidEndpointName(name string) bool { return endpointName.MatchString(name) }

func AssertDeployable(spec Spec, capabilities Capabilities) error {
	if !ValidEndpointName(spec.Name) {
		return fmt.Errorf("%w: name must have 2–50 lowercase letters, digits, or hyphens and start with a letter", ErrSpec)
	}
	if strings.TrimSpace(spec.Image) == "" || strings.ContainsAny(spec.Image, "\x00\r\n\t ") {
		return fmt.Errorf("%w: a container image is required", ErrSpec)
	}
	if spec.Port < 1 || spec.Port > 65535 {
		return fmt.Errorf("%w: port must be between 1 and 65535", ErrSpec)
	}
	if !validHealthPath(spec.HealthPath) {
		return fmt.Errorf("%w: healthPath must be an app-relative path", ErrSpec)
	}
	if err := ValidateScaling(spec.Scaling, capabilities); err != nil {
		return err
	}
	switch spec.Accelerator.Kind {
	case CPU:
		if !slices.Contains(capabilities.Accelerators, "cpu") {
			return fmt.Errorf("%w: CPU-only instances are unavailable", ErrUnsupported)
		}
	case GPU:
		if !(spec.Accelerator.MinVRAMGB > 0) || math.IsInf(spec.Accelerator.MinVRAMGB, 0) {
			return fmt.Errorf("%w: GPU minimum memory must be positive and finite", ErrSpec)
		}
		if !slices.ContainsFunc(capabilities.Accelerators, func(accelerator string) bool { return accelerator != "" && accelerator != "cpu" }) {
			return fmt.Errorf("%w: GPUs are unavailable", ErrUnsupported)
		}
	default:
		return fmt.Errorf("%w: accelerator kind must be cpu or gpu", ErrSpec)
	}
	if spec.Access != Private && spec.Access != Public {
		return fmt.Errorf("%w: access must be explicitly private or public", ErrSpec)
	}
	if spec.Access == Private && !capabilities.PlatformAuth && !spec.ServerEnforcesAuth {
		return fmt.Errorf("%w: private endpoints require authentication enforced by the model server", ErrSpec)
	}
	if spec.CPU < 0 || math.IsNaN(spec.CPU) || math.IsInf(spec.CPU, 0) || spec.MemoryMB < 0 {
		return fmt.Errorf("%w: compute and memory must be non-negative", ErrSpec)
	}
	for name, value := range spec.Env {
		if _, conflict := spec.SecretEnv[name]; conflict || !envName.MatchString(name) || strings.ContainsRune(value, 0) {
			return fmt.Errorf("%w: environment variable name or overlap is invalid", ErrSpec)
		}
	}
	for name, value := range spec.SecretEnv {
		if !envName.MatchString(name) || strings.ContainsRune(value, 0) {
			return fmt.Errorf("%w: secret environment variable name or value is invalid", ErrSpec)
		}
	}
	return nil
}

func ValidateScaling(scaling Scaling, capabilities Capabilities) error {
	if scaling.MinInstances < 0 || scaling.MaxInstances < max(1, scaling.MinInstances) || scaling.Concurrency < 0 {
		return fmt.Errorf("%w: scaling requires non-negative minimum and a maximum at least as large as one and the minimum", ErrSpec)
	}
	if scaling.MinInstances == 0 && !capabilities.ScaleToZero {
		return fmt.Errorf("%w: this provider cannot scale to zero", ErrUnsupported)
	}
	if low, high := capabilities.IdleTimeoutRange[0], capabilities.IdleTimeoutRange[1]; scaling.IdleTimeoutSeconds < low || scaling.IdleTimeoutSeconds > high {
		return fmt.Errorf("%w: idle timeout must be between %d and %d seconds", ErrSpec, low, high)
	}
	return nil
}

func validHealthPath(raw string) bool {
	path, err := url.ParseRequestURI(raw)
	if err != nil || path.Host != "" || path.IsAbs() || !strings.HasPrefix(path.Path, "/") ||
		strings.HasPrefix(path.Path, "//") || strings.ContainsAny(path.Path, "\\\x00\r\n") {
		return false
	}
	return true
}

func SetProvider(registry *bond.Registry, name string, provider Provider) error {
	if registry == nil || provider == nil {
		return ErrSpec
	}
	if name == "" {
		return bond.Replace(registry, Category, provider)
	}
	if err := bond.ReplaceNamed(registry, Category, name, provider); err != nil {
		return err
	}
	// Register is atomic and preserves an explicitly configured default.
	_ = bond.Register(registry, Category, provider)
	return nil
}

func GetProvider(registry *bond.Registry, name string) (Provider, bool) {
	if registry == nil {
		return nil, false
	}
	if name == "" {
		return bond.Get[Provider](registry, Category)
	}
	return bond.GetNamed[Provider](registry, Category, name)
}

func HasProvider(registry *bond.Registry, name string) bool {
	_, exists := GetProvider(registry, name)
	return exists
}

func GetAllProviders(registry *bond.Registry) (map[string]Provider, error) {
	if registry == nil {
		return map[string]Provider{}, nil
	}
	return bond.Named[Provider](registry, Category)
}

func RequireProvider(registry *bond.Registry, name string) (Provider, error) {
	if provider, exists := GetProvider(registry, name); exists {
		return provider, nil
	}
	return nil, ErrNoProvider
}
