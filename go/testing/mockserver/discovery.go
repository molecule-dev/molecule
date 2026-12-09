package mockserver

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"slices"
	"strings"

	"github.com/go-chi/chi/v5"
)

var chiParameter = regexp.MustCompile(`\{([A-Za-z_$][A-Za-z_0-9$]*)\}`)
var fixtureParameter = regexp.MustCompile(`([:*])[A-Za-z_$][A-Za-z_0-9$]*`)

// BuildFixtureSet applies directory or explicit fixtures first, then fills routes
// discovered on the mounted API router. The application handlers are never called.
func BuildFixtureSet(config Config) ([]Fixture, error) {
	values := slices.Clone(config.Fixtures)
	if values == nil && config.FixturesPath == "" && config.Router == nil && config.AppType != "" {
		path, err := ResolveFixturesPath(config.AppType, "")
		if err != nil {
			return nil, err
		}
		config.FixturesPath = path
	}
	if values == nil && config.FixturesPath != "" {
		loaded, err := LoadFixtures(config.FixturesPath)
		if err != nil {
			return nil, err
		}
		values = loaded
	}
	if config.Router == nil {
		return paginateFixtures(values, config.PaginatedRoutes)
	}
	seen := make(map[string]bool, len(values))
	for _, fixture := range values {
		seen[fixtureShape(fixture.Method, fixture.Path)] = true
	}
	err := chi.Walk(config.Router, func(method, path string, _ http.Handler, _ ...func(http.Handler) http.Handler) error {
		if !fixtureMethod(method) {
			return nil
		}
		mockPath := chiParameter.ReplaceAllString(path, ":$1")
		if strings.ContainsAny(mockPath, "{}") {
			return fmt.Errorf("mock server: route %s %s uses unsupported constrained parameters", method, path)
		}
		if base, wild := strings.CutSuffix(mockPath, "/*"); wild {
			mockPath = base + "/*path"
		}
		key := fixtureShape(method, mockPath)
		if seen[key] {
			return nil
		}
		seen[key] = true
		values = append(values, inferredFixture(method, mockPath))
		return nil
	})
	if err != nil {
		return nil, err
	}
	return paginateFixtures(values, config.PaginatedRoutes)
}

type fixturePage struct {
	Data  []json.RawMessage `json:"data"`
	Total int               `json:"total"`
}

func paginateFixtures(values []Fixture, paths []string) ([]Fixture, error) {
	for _, path := range paths {
		shape := fixtureShape(http.MethodGet, path)
		index := slices.IndexFunc(values, func(fixture Fixture) bool {
			return fixtureShape(fixture.Method, fixture.Path) == shape
		})
		if index == -1 {
			return nil, fmt.Errorf("mock server: pagination refers to an unknown GET route %s", path)
		}
		entry := &values[index]
		body, err := json.Marshal(entry.Success)
		if err != nil {
			return nil, err
		}
		var page fixturePage
		if json.Unmarshal(body, &page) == nil && page.Data != nil && page.Total >= len(page.Data) {
			if entry.Empty == nil {
				entry.Empty = fixturePage{Data: []json.RawMessage{}}
			}
			continue
		}
		var records []json.RawMessage
		if json.Unmarshal(body, &records) != nil || records == nil {
			return nil, errors.New("mock server: pagination requires a collection fixture")
		}
		entry.Success = fixturePage{Data: records, Total: len(records)}
		entry.Empty = fixturePage{Data: []json.RawMessage{}}
	}
	return values, nil
}

func fixtureShape(method, path string) string {
	return keyFor(method, strings.ToLower(fixtureParameter.ReplaceAllString(strings.TrimRight(path, "/"), "$1")))
}

func inferredFixture(method, path string) Fixture {
	result := Fixture{Method: method, Path: path}
	if method == http.MethodDelete {
		return result
	}
	body := json.RawMessage(`{}`)
	resource, _ := strings.CutPrefix(apiPath(path), "/api/")
	if method == http.MethodGet && !strings.ContainsAny(path, ":*") &&
		!strings.HasPrefix(resource, "reports/") && !strings.HasPrefix(resource, "storefront/") {
		body = json.RawMessage(`[]`)
	}
	result.Success, result.Empty = body, body
	return result
}
