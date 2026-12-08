// Package staging defines branch-scoped ephemeral application environments.
package staging

import (
	"context"
	"encoding/json"
	"regexp"
	"strings"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "staging"

type EnvironmentType string

const (
	Staging     EnvironmentType = "staging"
	Preview     EnvironmentType = "preview"
	Development EnvironmentType = "development"
	Production  EnvironmentType = "production"
)

type Environment struct {
	Slug       string                     `json:"slug"`
	Branch     string                     `json:"branch"`
	Type       EnvironmentType            `json:"type"`
	Name       string                     `json:"name"`
	CreatedAt  string                     `json:"createdAt"`
	APIURL     string                     `json:"apiUrl,omitempty"`
	AppURL     string                     `json:"appUrl,omitempty"`
	Driver     string                     `json:"driver"`
	DriverMeta map[string]json.RawMessage `json:"driverMeta,omitempty"`
}

type PortRange struct {
	Start int `json:"start"`
	End   int `json:"end"`
}

type Config struct {
	Name         string            `json:"name"`
	ProjectPath  string            `json:"projectPath"`
	PortRange    *PortRange        `json:"portRange,omitempty"`
	EnvOverrides map[string]string `json:"envOverrides,omitempty"`
}

func (Config) String() string     { return "Staging driver configuration" }
func (c Config) GoString() string { return c.String() }

type URLs struct {
	API string `json:"api,omitempty"`
	App string `json:"app,omitempty"`
}

type ServiceHealth struct {
	Status    string `json:"status"`
	LatencyMS *int64 `json:"latencyMs,omitempty"`
}

type Health struct {
	Healthy bool           `json:"healthy"`
	API     *ServiceHealth `json:"api,omitempty"`
	App     *ServiceHealth `json:"app,omitempty"`
}

type Service string

const (
	API Service = "api"
	App Service = "app"
	All Service = "all"
)

type LogOptions struct {
	Service Service `json:"service,omitempty"`
	Tail    int     `json:"tail,omitempty"`
	Follow  bool    `json:"follow,omitempty"`
}

type Logs struct {
	Lines   []string `json:"lines"`
	Service Service  `json:"service"`
}

type Prerequisites struct {
	Met     bool     `json:"met"`
	Missing []string `json:"missing"`
}

type Driver interface {
	Name() string
	CheckPrerequisites(context.Context) (Prerequisites, error)
	Up(context.Context, Environment, Config) (URLs, error)
	Down(context.Context, Environment, Config) error
	Health(context.Context, Environment, Config) (Health, error)
	Logs(context.Context, Environment, Config, LogOptions) (Logs, error)
	List(context.Context, Config) ([]Environment, error)
}

func SetProvider(registry *bond.Registry, driver Driver) error {
	return bond.Bind(registry, Category, driver)
}

func GetProvider(registry *bond.Registry) (Driver, bool) {
	return bond.GetSingleton[Driver](registry, Category)
}

func HasProvider(registry *bond.Registry) bool {
	_, found := GetProvider(registry)
	return found
}

var separator = regexp.MustCompile(`[^a-z0-9]+`)

// BranchToSlug normalizes a branch for port allocation, names and local paths.
func BranchToSlug(branch string, maxLength ...int) string {
	limit := 40
	if len(maxLength) != 0 {
		limit = maxLength[0]
	}
	if limit < 1 {
		return ""
	}
	branch = strings.TrimPrefix(strings.ToLower(branch), "refs/heads/")
	slug := strings.Trim(separator.ReplaceAllString(branch, "-"), "-")
	return strings.TrimRight(slug[:min(len(slug), limit)], "-")
}
